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
 *    (`src/migrate.ts`), name no Postgres package and read no `DATABASE_URL` (nor `DEPLOYED_MANIFEST`, but the
 *    SQLite one, whose server gates the deploy). `--template memory` is given after a bare `--`, as
 *    `pnpm dlx create-causalog app -- --template memory` passes it, through both `npm exec` and `pnpm dlx`.
 * 5. For SQLite, the store keeps what it appends in its file across processes, and the server's deploy gate
 *    refuses a registry the kept manifest is ahead of (a raised revision) before the store opens the file.
 *
 * The scratch install takes everything else from the registry (pnpm, `--prefer-offline`). Plain Node (>= 22.18).
 */
import { execFileSync, spawnSync } from "node:child_process";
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
		const env = { ...process.env, DATABASE_FILE: join(dir, "smoke.db"), DEPLOYED_MANIFEST: join(dir, "smoke-manifest.json") };
		// The store logs its schema steps on standard output when it opens the file: the answer is the last line.
		const last = (out: string) => out.trimEnd().split("\n").at(-1) ?? "";
		const id = last(run("node", ["smoke-store.ts", "write"], dir, env));
		const title = last(run("node", ["smoke-store.ts", "read", id], dir, env));
		if (title !== "Seeing Like a State") throw new Error(`a second process read ${JSON.stringify(title)} for ${id}, not the book the first appended`);
		console.log(`  the server's store kept ${id} in DATABASE_FILE across two processes`);
	};

	/**
	 * The SQLite server's deploy gate: a first deploy (no manifest kept) opens the file and keeps the manifest, a second
	 * passes against it, and a registry the kept manifest is ahead of (a raised revision) is refused with `DeployRefused`
	 * before the store opens the file, which is never created. With no `DEPLOYED_MANIFEST`, nothing opens either. The
	 * manifest is kept in a folder that does not exist yet (`deploy/`, as the README's command has it), and only once
	 * the store has opened the file: a file the store cannot open keeps no manifest.
	 */
	const gated = (dir: string) => {
		writeFileSync(
			join(dir, "smoke-gate.ts"),
			`import { Cause, Effect, Exit, Layer } from "effect"
import { Store } from "./src/server.ts"

const exit = await Effect.runPromiseExit(Effect.scoped(Layer.build(Store)))
if (Exit.isSuccess(exit)) console.log("store opened")
else {
	const error = Cause.squash(exit.cause)
	console.error(error instanceof Error ? \`\${error.name}: \${error.message}\` : String(error))
	process.exitCode = 1
}
`
		);
		const manifest = join(dir, "deploy", "manifest.json");
		const open = (file: string, env: NodeJS.ProcessEnv = { DEPLOYED_MANIFEST: manifest }) => {
			const { DEPLOYED_MANIFEST: _, ...rest } = process.env;
			const exit = spawnSync("node", ["smoke-gate.ts"], { cwd: dir, env: { ...rest, ...env, DATABASE_FILE: join(dir, file) }, encoding: "utf8", timeout: childTimeout });
			return { status: exit.status, stdout: exit.stdout, stderr: exit.stderr };
		};
		const first = open("gate.db");
		if (first.status !== 0 || !first.stdout.includes("store opened")) throw new Error(`a first deploy did not open the store:\n${first.stderr}`);
		const kept = JSON.parse(readFileSync(manifest, "utf8")) as { version: number; registry: { description: Record<string, { revision: number }> } };
		if (kept.version !== 2 || kept.registry.description["BookAdded"] === undefined) throw new Error("a first deploy kept no version 2 manifest describing BookAdded");
		const firstKept = readFileSync(manifest, "utf8");
		const second = open("gate.db");
		if (second.status !== 0) throw new Error(`a second deploy, against the kept manifest, was refused:\n${second.stderr}`);

		kept.registry.description["BookAdded"]!.revision = 5;
		const ahead = `${JSON.stringify(kept)}\n`;
		writeFileSync(manifest, ahead);
		const refused = open("gate-ahead.db");
		if (refused.status === 0) throw new Error("a registry the kept manifest is ahead of was deployed");
		if (!refused.stderr.includes("DeployRefused") || !refused.stderr.includes("BookAdded")) throw new Error(`the raised revision was not refused by the gate:\n${refused.stderr}`);
		if (existsSync(join(dir, "gate-ahead.db"))) throw new Error("the gate refused the deploy after the store opened the file: the schema was applied");
		if (readFileSync(manifest, "utf8") !== ahead) throw new Error("a refused deploy replaced the kept manifest");

		// A database file the store cannot open (its folder does not exist): the gate passes, the open fails, and no
		// manifest is kept, a first one or a replacement.
		const unopened = join(dir, "deploy-unopened", "manifest.json");
		const failed = open(join("no-such-folder", "gate.db"), { DEPLOYED_MANIFEST: unopened });
		if (failed.status === 0) throw new Error("the store opened a database file in a folder that does not exist");
		if (existsSync(unopened)) throw new Error("a manifest was kept for a start whose store did not open the file");
		// The first deploy's manifest kept again, so the gate passes and the open is what fails; written indented, so a
		// manifest kept by this start, the same one written compact, would show.
		writeFileSync(manifest, `${JSON.stringify(JSON.parse(firstKept), null, 2)}\n`);
		const before = readFileSync(manifest, "utf8");
		const failedAgain = open(join("no-such-folder", "gate.db"));
		if (failedAgain.status === 0) throw new Error("the store opened a database file in a folder that does not exist");
		if (readFileSync(manifest, "utf8") !== before) throw new Error("a start whose store did not open the file replaced the kept manifest");

		const unset = open("gate-unset.db", {});
		if (unset.status === 0 || !unset.stderr.includes("DEPLOYED_MANIFEST is not set")) throw new Error(`a deploy with no DEPLOYED_MANIFEST was not refused:\n${unset.stderr}`);
		if (existsSync(join(dir, "gate-unset.db"))) throw new Error("a deploy with no DEPLOYED_MANIFEST opened the file");
		console.log("  the server's gate kept the manifest, and refused a raised revision before the store opened the file");
	};

	// 4. The other templates: scaffold each, check it holds nothing of Postgres, install, test, type-check.
	const postgresOnly = ["@causalog/postgres", "@effect/sql-pg", "\"pg\"", "DATABASE_URL", "DEPLOYED_MANIFEST"];
	for (const [folder, flags] of [
		["app-memory", ["--", "--template", "memory"]],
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
				// The SQLite server gates the deploy against the manifest kept at DEPLOYED_MANIFEST, as Postgres's migrate.ts does.
				const named = postgresOnly.filter((word) => text.includes(word) && !(flags[1] === "sqlite" && word === "DEPLOYED_MANIFEST"));
				if (named.length > 0) throw new Error(`${folder}/${f} names ${named.join(", ")}: it is not on Postgres`);
			}
			if (flags[1] === "sqlite" && !readFileSync(join(dir, "package.json"), "utf8").includes('"@causalog/sqlite"'))
				throw new Error(`${folder} does not depend on @causalog/sqlite`);
			console.log(`  ${written.length} files, none of them Postgres's`);
			if (flags[0] === "--") {
				// The bare `--` through pnpm dlx too: the same files.
				const viaDlx = join(work, `${folder}-dlx`);
				run("pnpm", [`--package=${creator}`, "dlx", "create-causalog", `${folder}-dlx`, ...flags], work);
				if (JSON.stringify(files(viaDlx).sort()) !== JSON.stringify(written)) throw new Error(`pnpm dlx ${flags.join(" ")} wrote other files than npm exec`);
				console.log(`  npm exec and pnpm dlx took ${flags.join(" ")}`);
			}
			installAndCheck(dir);
			if (flags[1] === "sqlite") {
				keptInTheFile(dir);
				gated(dir);
			}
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
