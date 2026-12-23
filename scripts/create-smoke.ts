#!/usr/bin/env node
/**
 * create-smoke: `npm create causalog` as a user runs it, against the packed packages (DOC03).
 *
 *   node scripts/create-smoke.ts [--keep]
 *
 * 1. Packs every public workspace package with `pnpm pack` (its `prepack` builds it; `create-causalog`'s
 *    build generates its template from `examples/getting-started`).
 * 2. Runs the creator from its tarball the two ways `npm create` and `pnpm create` do (`npm exec` and
 *    `pnpm dlx` of the `create-` package) into a scratch folder outside the workspace, and checks both wrote the
 *    same files.
 * 3. Installs the scaffolded project with every causalog package taken from its tarball (pnpm overrides:
 *    the registry does not have them yet), and runs its `test` and `typecheck` scripts.
 * 4. Does the same for every other template: `--template memory`, `--template sqlite` and `--empty`, each
 *    scaffolded with `npm exec`. A template on a store other than Postgres must hold no Postgres-only file
 *    (`src/migrate.ts`), name no Postgres package and read no `DATABASE_URL` or `DEPLOYED_MANIFEST`.
 *
 * The scratch install takes everything else from the registry (pnpm, `--prefer-offline`). Plain Node (>= 22.18).
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const keep = process.argv.includes("--keep");
const work = mkdtempSync(join(tmpdir(), "ges-create-smoke-"));
const tarballs = join(work, "tarballs");
mkdirSync(tarballs);

/** Every child process gets this long: an install, a test run or a type-check takes well under it. */
const childTimeout = 300_000;

const run = (cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env): string =>
	execFileSync(cmd, args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], timeout: childTimeout });

const failures: string[] = [];
const step = (title: string, body: () => void) => {
	console.log(`\n== ${title}`);
	try {
		body();
	} catch (e) {
		const err = e as { stdout?: string; message?: string };
		failures.push(`${title}: ${err.stdout ?? ""}${err.message ?? String(e)}`);
	}
};

// 1. Pack.
const packed = new Map<string, string>();
step("pack the public packages", () => {
	for (const dir of readdirSync(join(root, "packages")).sort()) {
		const manifestPath = join(root, "packages", dir, "package.json");
		if (!existsSync(manifestPath)) continue;
		const pkg = JSON.parse(readFileSync(manifestPath, "utf8")) as { name: string; version: string; private?: boolean };
		if (pkg.private) continue;
		run("pnpm", ["pack", "--pack-destination", tarballs], join(root, "packages", dir));
		// A scoped name packs as `<scope>-<name>-<version>.tgz` (`@causalog/api` → `causalog-api-0.1.0.tgz`).
		const tgz = readdirSync(tarballs).find((f) => f === `${pkg.name.replace(/^@/, "").replace("/", "-")}-${pkg.version}.tgz`);
		if (!tgz) throw new Error(`${pkg.name}: pnpm pack wrote no tarball`);
		packed.set(pkg.name, join(tarballs, tgz));
		console.log(`  ${tgz}`);
	}
});

const creator = packed.get("create-causalog");
if (!creator) failures.push("create-causalog was not packed");
else {
	// 2. Scaffold, as `npm create causalog app` (= `npm exec create-causalog app`) and as
	// `pnpm create causalog app` (= `pnpm dlx create-causalog app`) do.
	const viaNpm = join(work, "app-npm");
	const viaPnpm = join(work, "app-pnpm");
	const files = (dir: string, prefix = ""): string[] =>
		readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
			entry.isDirectory() ? files(join(dir, entry.name), `${prefix}${entry.name}/`) : [`${prefix}${entry.name}`]
		);
	step("scaffold with npm exec and pnpm dlx", () => {
		const out = run("npm", ["exec", "--yes", `--package=${creator}`, "--", "create-causalog", "app-npm"], work);
		console.log(out.trimEnd().split("\n").map((l) => `  | ${l}`).join("\n"));
		run("pnpm", [`--package=${creator}`, "dlx", "create-causalog", "app-pnpm"], work);
		const a = files(viaNpm).sort();
		const b = files(viaPnpm).sort();
		if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`npm and pnpm wrote different files:\n${a.join(" ")}\n${b.join(" ")}`);
		for (const f of a) {
			const same = (f === "package.json" || f === "README.md")
				? readFileSync(join(viaNpm, f), "utf8").replaceAll("app-npm", "app") === readFileSync(join(viaPnpm, f), "utf8").replaceAll("app-pnpm", "app")
				: readFileSync(join(viaNpm, f), "utf8") === readFileSync(join(viaPnpm, f), "utf8");
			if (!same) throw new Error(`npm and pnpm wrote different ${f}`);
		}
		const manifest = JSON.parse(readFileSync(join(viaNpm, "package.json"), "utf8")) as { name: string };
		if (manifest.name !== "app-npm") throw new Error(`the package is named ${manifest.name}, not after its folder`);
		if (!a.includes(".gitignore")) throw new Error("no .gitignore");
		console.log(`  ${a.length} files, the same from both; package named app-npm`);
	});

	// 3. Install from the tarballs, test, type-check.
	const overrides = [...packed].filter(([name]) => name !== "create-causalog").map(([name, file]) => `  "${name}": "file:${file}"`);
	/** Installs the project in `dir` with the causalog packages from their tarballs, and runs its tests and type-check. */
	const installAndCheck = (dir: string) => {
		writeFileSync(
			join(dir, "pnpm-workspace.yaml"),
			`# create-smoke: the causalog packages from their tarballs, until they are on the registry.\noverrides:\n${overrides.join("\n")}\nallowBuilds:\n  esbuild: true\n`
		);
		run("pnpm", ["install", "--prefer-offline", "--config.confirmModulesPurge=false"], dir);
		const test = run("pnpm", ["test"], dir);
		console.log(test.trimEnd().split("\n").filter((l) => /Test Files|Tests /.test(l)).map((l) => `  | ${l.trim()}`).join("\n"));
		run("pnpm", ["run", "typecheck"], dir);
		console.log("  pnpm test and pnpm run typecheck pass");
	};
	step("install the scaffolded project from the tarballs, test and type-check it", () => installAndCheck(viaNpm));

	/**
	 * The SQLite server's store keeps what it appends in its file: one process records a book through the server's
	 * `Store`, a second one, on the same `DATABASE_FILE`, reads it back.
	 */
	const keptInTheFile = (dir: string) => {
		writeFileSync(
			join(dir, "smoke-store.ts"),
			`import { Effect } from "effect"
import { Actor, Commands, EventStore } from "causalog"
import { BookAdded } from "./src/commands.ts"
import { library } from "./src/events.ts"
import { Store } from "./src/server.ts"

const [mode, id] = process.argv.slice(2)
const program = mode === "write"
	? Effect.map(Commands.run(BookAdded, { title: "Seeing Like a State", isbn: "978-0300078152" }), (r) => r.ids.bookAdded)
	: Effect.flatMap(EventStore.for(library), (store) => Effect.map(store.getById(id as never, "BookAdded"), (e) => e.payload.title))
console.log(await Effect.runPromise(program.pipe(Actor.provide(Actor.test()), Effect.provide(Store)) as Effect.Effect<string>))
`
		);
		const env = { ...process.env, DATABASE_FILE: join(dir, "smoke.db") };
		// The store logs its schema steps on standard output when it opens the file: the answer is the last line.
		const last = (out: string) => out.trimEnd().split("\n").at(-1) ?? "";
		const id = last(run("node", ["smoke-store.ts", "write"], dir, env));
		const title = last(run("node", ["smoke-store.ts", "read", id], dir, env));
		if (title !== "Seeing Like a State") throw new Error(`a second process read ${JSON.stringify(title)} for ${id}, not the book the first appended`);
		console.log(`  the server's store kept ${id} in DATABASE_FILE across two processes`);
	};

	// 4. The other templates: scaffold each, check it holds nothing of Postgres, install, test, type-check.
	const postgresOnly = ["@causalog/postgres", "@effect/sql-pg", "\"pg\"", "DATABASE_URL", "DEPLOYED_MANIFEST"];
	for (const [folder, flags] of [
		["app-memory", ["--template", "memory"]],
		["app-sqlite", ["--template", "sqlite"]],
		["app-empty", ["--empty"]],
	] as const) {
		const dir = join(work, folder);
		step(`create ${flags.join(" ")}: scaffold, install from the tarballs, test and type-check it`, () => {
			run("npm", ["exec", "--yes", `--package=${creator}`, "--", "create-causalog", folder, ...flags], work);
			const written = files(dir).sort();
			if (written.includes("src/migrate.ts")) throw new Error(`${folder} has src/migrate.ts, a Postgres-only file`);
			for (const f of written.filter((f) => f === "package.json" || /^(src|test)\/.*\.ts$/.test(f))) {
				const text = readFileSync(join(dir, f), "utf8");
				const named = postgresOnly.filter((word) => text.includes(word));
				if (named.length > 0) throw new Error(`${folder}/${f} names ${named.join(", ")}: it is not on Postgres`);
			}
			if (flags[1] === "sqlite" && !readFileSync(join(dir, "package.json"), "utf8").includes('"@causalog/sqlite"'))
				throw new Error(`${folder} does not depend on @causalog/sqlite`);
			console.log(`  ${written.length} files, none of them Postgres's`);
			installAndCheck(dir);
			if (flags[1] === "sqlite") keptInTheFile(dir);
		});
	}
}

if (keep) console.log(`\nkept ${work}`);
else rmSync(work, { recursive: true, force: true });
if (failures.length > 0) {
	console.error(`\ncreate-smoke: failed\n${failures.map((f) => `  - ${f}`).join("\n")}`);
	process.exit(1);
}
console.log("\ncreate-smoke: ok");
