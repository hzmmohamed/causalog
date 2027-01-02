#!/usr/bin/env node
/**
 * workers-check: every published entry, bundled as Cloudflare Workers bundle it (C15). Run after `pnpm build`.
 *
 *   node scripts/workers-check.ts
 *
 * Each entry of a package's `exports` is bundled with esbuild from its built `dist` file, as wrangler bundles a
 * Worker: the `workerd`, `worker` and `browser` conditions, `module` before `main`, platform `neutral`, so nothing
 * Node-only is assumed. Every published entry has a kind in `ENTRIES` below (an entry missing there fails the check,
 * so a new entry is classified when it is added):
 *
 * - `clean`: the core, the memory store, the store kit, the sync protocol, the key-value store, the Durable Object
 *   port and the packages a browser or a Worker imports. Fails on
 *   - an import of a Node built-in (`node:fs`, or `fs`, as tsup writes it), static or dynamic, that the bundle
 *     keeps;
 *   - an import that throws where Node's globals are absent: the bundle is evaluated in a fresh `node:vm` context
 *     holding only the Web globals a Worker has, with no `process`, `Buffer`, `global`, `require`,
 *     `setImmediate`, `__dirname` or `__filename`;
 *   - a read of one of those globals at import by a module of this repository (a dependency may probe for one, as
 *     `effect` does with `globalThis.process?.hrtime`, provided its import does not throw).
 * - `node-compat`: the Postgres store and the Alchemy package's runtime entry, which a Worker runs with
 *   `nodejs_compat`. Node built-ins and `cloudflare:*` stay external; the entry must bundle (an import the bundle
 *   keeps but cannot resolve fails). An Alchemy runtime entry (`alchemyRuntime`) is bundled with
 *   `globalThis.__ALCHEMY_RUNTIME__` defined as `true`, as Alchemy's own bundler does, and fails when the bundle
 *   holds provider code: a resource provider (`…Provider.ts`), the Cloudflare API client (`@distilled.cloud/*`), or
 *   Alchemy's plan, apply and state machinery.
 * - `node-only`: not bundled; the reason is written beside it (the CLI, the test kits that import `node:fs`, the
 *   deploy-time constructs).
 *
 * A package with no `exports` is reported: skipped when it is private or only a command (`bin`), a failure
 * otherwise, so every published entry has a kind.
 *
 * Gzipped sizes follow PF01's bench (`packages/causalog/bench/runtime/bundle.ts`): minified ESM, gzip level 9, every
 * file of the output; `gzip_kB` with every dependency, peer and dev dependency external, `with_deps_gzip_kB` with
 * only the peers external; rounded to 3 significant figures (the bench's `round3`) before the comparison. One thing
 * differs: the bench bundles for platform `node`, this script for `neutral` with the workerd conditions, so a
 * dependency that ships a different file to Workers measures differently (today the two agree to within 0.03 kB). An
 * entry the bench names fails when either number is over its budget in `packages/causalog/bench/runtime/budgets.json`
 * (`bundle.<name>.gzip_kB`, `bundle.<name>.with_deps_gzip_kB`); the budgets are the bench's, not this script's.
 *
 * `pnpm workers-check` runs this script and its tests (`scripts/workers-check.test.ts`); `pnpm dist-smoke` runs it
 * after the dist smoke test, which is how CI runs it.
 *
 * Plain Node (>= 22.18 strips the types); uses the root `esbuild` dev dependency.
 */
import { build, type BuildOptions, type Metafile, type Plugin } from "esbuild";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { join, relative, resolve } from "node:path";
import vm from "node:vm";
import { gzipSync } from "node:zlib";

const root = resolve(import.meta.dirname, "..");

/** The conditions wrangler bundles a Worker with. */
export const WORKERD_CONDITIONS = ["workerd", "worker", "browser"] as const;

export type EntryKind = "clean" | "node-compat" | "node-only";

export interface Entry {
	/** The specifier a user imports, as `causalog/memory`. */
	readonly name: string;
	/** The file bundled. */
	readonly file: string;
	readonly kind: Exclude<EntryKind, "node-only">;
	/** Bundled with `__ALCHEMY_RUNTIME__` defined, and refused when it holds provider code. */
	readonly alchemyRuntime?: boolean;
	/** The entry's name in the bench's budgets (`bundle.<budget>.gzip_kB`), when it has one. */
	readonly budget?: string;
	/** The dependencies kept external for `gzip_kB` (every dependency, peer and dev dependency) and `with_deps_gzip_kB` (the peers). */
	readonly dependencies?: ReadonlyArray<string>;
	readonly peers?: ReadonlyArray<string>;
}

export interface EntryReport {
	readonly entry: Entry;
	readonly failures: ReadonlyArray<string>;
	readonly gzipKb?: number;
	readonly withDepsGzipKb?: number;
}

/** Budgets by metric name, as `budgets.json` holds them: `{ "bundle.root.gzip_kB": 50.4 }`. */
export type Budgets = Readonly<Record<string, number>>;

// ============================================================================
// Which entries are checked
// ============================================================================

export type Kind =
	| { readonly kind: "clean"; readonly budget?: string }
	| { readonly kind: "node-compat"; readonly budget?: string; readonly alchemyRuntime?: boolean }
	| { readonly kind: "node-only"; readonly why: string };

/**
 * Every published entry, by package directory and `exports` subpath. Budget names are the bench's
 * (`bench/runtime/bundle.ts`): the core's entries by subpath, a store package by its store's name.
 */
const ENTRIES: EntryTable = {
	causalog: {
		".": { kind: "clean", budget: "root" },
		"./store": { kind: "clean", budget: "store" },
		"./store/authoring": { kind: "clean" },
		"./memory": { kind: "clean", budget: "memory" },
		"./sync-ports": { kind: "clean" },
		"./internal": { kind: "clean" },
	},
	"json-logic-effect": { ".": { kind: "clean" }, "./JsonLogic": { kind: "clean" } },
	sync: { ".": { kind: "clean" }, "./hub": { kind: "clean" }, "./device": { kind: "clean" } },
	kv: { ".": { kind: "clean" } },
	do: {
		".": { kind: "clean" },
		"./sync": { kind: "clean" },
		"./testing": { kind: "node-only", why: "the Durable Object shim, over node:sqlite" },
	},
	atom: { ".": { kind: "clean" } },
	"auth-oidc": { ".": { kind: "clean" } },
	api: {
		".": { kind: "clean" },
		"./cli": { kind: "node-only", why: "the command-line client, run by Node" },
	},
	postgres: { ".": { kind: "node-compat", budget: "postgres" } },
	projection: { ".": { kind: "clean" }, "./internal": { kind: "clean" } },
	"projection-postgres": {
		".": { kind: "node-compat" },
		"./qb": { kind: "node-compat" },
		"./testing": { kind: "node-only", why: "the SQL test harness, over @effect/sql-pg and the GES_PG_URL server" },
		"./internal": { kind: "node-compat" },
	},
	"projection-postgraphile": { ".": { kind: "node-compat" } },
	"projection-hosting": { ".": { kind: "node-compat" } },
	sqlite: { ".": { kind: "clean", budget: "sqlite" } },
	testing: {
		".": { kind: "node-only", why: "expectDomainMap and Lock.check import node:fs when they run" },
		"./store": { kind: "node-compat" },
		"./internal": { kind: "node-only", why: "Lock.check imports node:fs when it runs" },
		"./sync": { kind: "clean" },
	},
	alchemy: {
		".": { kind: "node-only", why: "deploy-time constructs, run by the Alchemy CLI" },
		"./Aws": { kind: "node-only", why: "runs on AWS Lambda (Node), not in a Worker" },
		"./Cloudflare": { kind: "node-compat", alchemyRuntime: true },
	},
};

/** The entries' kinds, by package directory and `exports` subpath. */
export type EntryTable = Readonly<Record<string, Readonly<Record<string, Kind>>>>;

interface PackageJson {
	readonly name: string;
	readonly private?: boolean;
	readonly bin?: string | Record<string, string>;
	readonly exports?: Record<string, string | { readonly import?: string | { readonly default?: string } }>;
	readonly dependencies?: Record<string, string>;
	readonly peerDependencies?: Record<string, string>;
	readonly devDependencies?: Record<string, string>;
}

/**
 * The entries of the packages under `packagesDir` as `table` classifies them, the ones skipped (with why), and a
 * failure for each published entry `table` does not classify, each name in `table` that is not published, and each
 * package with no `exports` that is neither private nor only a command.
 */
export const repositoryEntries = (
	packagesDir: string = join(root, "packages"),
	table: EntryTable = ENTRIES
): { entries: ReadonlyArray<Entry>; skipped: ReadonlyArray<string>; failures: ReadonlyArray<string> } => {
	const entries: Array<Entry> = [];
	const skipped: Array<string> = [];
	const failures: Array<string> = [];
	const read = (dir: string) => JSON.parse(readFileSync(join(packagesDir, dir, "package.json"), "utf8")) as PackageJson;
	const dirs = packageDirs(packagesDir);
	for (const dir of Object.keys(table)) {
		if (!dirs.includes(dir)) {
			failures.push(`packages/${dir}: named in ENTRIES but missing`);
			continue;
		}
		const pkg = read(dir);
		for (const subpath of Object.keys(table[dir]!)) {
			if (pkg.exports?.[subpath] === undefined) failures.push(`${pkg.name}: ENTRIES names "${subpath}", which it does not export`);
		}
	}
	for (const dir of dirs) {
		const pkgDir = join(packagesDir, dir);
		const pkg = read(dir);
		if (pkg.exports === undefined) {
			if (pkg.private === true) skipped.push(`${pkg.name} (private, no exports)`);
			else if (pkg.bin !== undefined) skipped.push(`${pkg.name} (a command, no exports)`);
			else failures.push(`${pkg.name}: published with no exports, so no entry of it is checked`);
			continue;
		}
		for (const [subpath, target] of Object.entries(pkg.exports)) {
			// A pattern (`./types/*`) publishes declarations only: no JavaScript to bundle.
			if (subpath === "./package.json" || subpath.includes("*")) continue;
			const name = subpath === "." ? pkg.name : `${pkg.name}/${subpath.slice(2)}`;
			const kind = table[dir]?.[subpath];
			if (kind === undefined) {
				failures.push(`${name}: a published entry with no kind in scripts/workers-check.ts (ENTRIES["${dir}"]["${subpath}"])`);
				continue;
			}
			if (kind.kind === "node-only") {
				skipped.push(`${name} (${kind.why})`);
				continue;
			}
			const esm = typeof target === "string" ? target : target.import;
			const file = typeof esm === "string" ? esm : esm?.default;
			if (file === undefined) {
				failures.push(`${name}: no ESM file in its exports`);
				continue;
			}
			const withSubpaths = (names: ReadonlyArray<string>) => names.flatMap((n) => [n, `${n}/*`]);
			const peers = Object.keys(pkg.peerDependencies ?? {});
			entries.push({
				name,
				file: join(pkgDir, file),
				kind: kind.kind,
				...(kind.budget !== undefined ? { budget: kind.budget } : {}),
				...("alchemyRuntime" in kind && kind.alchemyRuntime ? { alchemyRuntime: true } : {}),
				dependencies: withSubpaths([...Object.keys(pkg.dependencies ?? {}), ...peers, ...Object.keys(pkg.devDependencies ?? {})]),
				peers: withSubpaths(peers),
			});
		}
	}
	return { entries, skipped, failures };
};

/** The package directories under `packagesDir` (those with a `package.json`). */
const packageDirs = (packagesDir: string): ReadonlyArray<string> =>
	readdirSync(packagesDir, { withFileTypes: true })
		.filter((d) => d.isDirectory() && existsSync(join(packagesDir, d.name, "package.json")))
		.map((d) => d.name)
		.sort();

/** The budgets of `budgets.json` (PF01), by metric: each budget's `max`. */
export const readBudgets = (file: string): Budgets => {
	const json = JSON.parse(readFileSync(file, "utf8")) as { readonly budgets: Record<string, { readonly max?: number }> };
	return Object.fromEntries(
		Object.entries(json.budgets).flatMap(([metric, b]) => (metric.startsWith("bundle.") && b.max !== undefined ? [[metric, b.max]] : []))
	);
};

// ============================================================================
// Bundling
// ============================================================================

const BUILTINS: ReadonlySet<string> = new Set(builtinModules);

/** `node:fs`, `fs`, `fs/promises`. */
export const isNodeBuiltin = (specifier: string): boolean =>
	specifier.startsWith("node:") || BUILTINS.has(specifier) || BUILTINS.has(specifier.split("/")[0]!);

/** Provider code, which an Alchemy runtime bundle must not hold. */
const PROVIDER_CODE: ReadonlyArray<RegExp> = [
	/\/node_modules\/(?:alchemy|@alchemy\.run\/[^/]+)\/(?:.*\/)?[A-Za-z0-9]+Provider\.[cm]?[jt]sx?$/,
	/\/node_modules\/@distilled\.cloud\//,
	/\/node_modules\/alchemy\/(?:lib|src)\/(?:Apply|Plan|Deploy|DeployRetry|Destroy|Diff|Drift|Nuke|EvalStack)\.[jt]s$/,
	/\/node_modules\/alchemy\/(?:lib|src)\/(?:Cli|Local|State|Bundle)\//,
];

/** Imports a node-compat bundle may keep unresolved, each with the reason it never runs in a Worker. */
const OPTIONAL: Readonly<Record<string, string>> = {
	"pg-native": "pg requires it inside a try block, only when `pg.native` is read",
};

/**
 * Keeps Node built-ins and `cloudflare:*` external, and records an import that does not resolve (kept external, so
 * the bundle still builds and the check says which import it is).
 */
const resolvePlugin = (unresolved: Map<string, string>): Plugin => ({
	name: "workers-check",
	setup(b) {
		b.onResolve({ filter: /.*/ }, async (args) => {
			if ((args.pluginData as { inner?: boolean } | undefined)?.inner === true) return undefined;
			if (isNodeBuiltin(args.path) || args.path.startsWith("cloudflare:")) return { path: args.path, external: true };
			const result = await b.resolve(args.path, {
				kind: args.kind,
				importer: args.importer,
				resolveDir: args.resolveDir,
				pluginData: { inner: true },
			});
			if (result.errors.length > 0) {
				if (!unresolved.has(args.path)) unresolved.set(args.path, args.importer);
				return { path: args.path, external: true };
			}
			return result;
		});
	},
});

const baseOptions = (entry: Entry): BuildOptions => ({
	entryPoints: [entry.file],
	absWorkingDir: root,
	bundle: true,
	write: false,
	outdir: "out",
	platform: "neutral",
	conditions: [...WORKERD_CONDITIONS],
	mainFields: ["module", "main"],
	// The dist files are JavaScript; no tsconfig `paths` may send an import back to a package's sources.
	tsconfigRaw: "{}",
	logLevel: "silent",
	...(entry.alchemyRuntime === true ? { define: { "globalThis.__ALCHEMY_RUNTIME__": "true" } } : {}),
});

const where = (file: string) => (file.includes("/node_modules/") ? file.slice(file.lastIndexOf("/node_modules/") + 14) : relative(root, resolve(root, file)));

/** 3 significant figures, as the bench's `round3` (`bench/runtime/stats.ts`) rounds. */
export const round3 = (x: number): number => (x === 0 || !Number.isFinite(x) ? x : Number(x.toPrecision(3)));

/** Gzipped size in kB, rounded as the bench rounds it. */
const gzipKb = async (entry: Entry, external: ReadonlyArray<string>): Promise<number> => {
	const result = await build({ ...baseOptions(entry), format: "esm", minify: true, external: [...external], plugins: [resolvePlugin(new Map())] });
	const bytes = result.outputFiles!.reduce((sum, f) => sum + gzipSync(f.contents, { level: 9 }).length, 0);
	return round3(bytes / 1024);
};

/** The Web globals a Worker has, copied from this process into the evaluation's context. */
const WEB_GLOBALS = [
	"AbortController", "AbortSignal", "Blob", "BroadcastChannel", "CompressionStream", "DecompressionStream", "Event",
	"EventTarget", "FormData", "Headers", "MessageChannel", "ReadableStream", "Request", "Response", "TextDecoder",
	"TextEncoder", "TransformStream", "URL", "URLSearchParams", "WebSocket", "WritableStream", "atob", "btoa",
	"clearInterval", "clearTimeout", "console", "crypto", "fetch", "navigator", "performance", "queueMicrotask",
	"setInterval", "setTimeout", "structuredClone",
] as const;

/** The Node globals a Worker does not have (without `nodejs_compat`). */
export const NODE_GLOBALS = ["process", "Buffer", "global", "require", "setImmediate", "__dirname", "__filename"] as const;

/**
 * Evaluates the bundle (CommonJS, unminified, so esbuild's `// <file>` comments say which module each line is)
 * where Node's globals are absent, and records each read of one with the module that made it.
 */
const evaluate = (code: string): { readonly error?: unknown; readonly reads: ReadonlyArray<{ global: string; module: string }> } => {
	const lines = code.split("\n");
	const starts: Array<{ line: number; module: string }> = [];
	lines.forEach((text, i) => {
		const m = /^\/\/ (\S+\.[cm]?[jt]sx?)$/.exec(text);
		if (m !== null) starts.push({ line: i + 1, module: m[1]! });
	});
	const moduleAt = (line: number) => {
		let found = "(bundle)";
		for (const s of starts) {
			if (s.line > line) break;
			found = s.module;
		}
		return found;
	};
	const reads: Array<{ global: string; module: string }> = [];
	const sandbox: Record<string, unknown> = {};
	for (const name of WEB_GLOBALS) if (name in globalThis) sandbox[name] = (globalThis as Record<string, unknown>)[name];
	const context = vm.createContext(sandbox);
	const record = (global: string, stack: string | undefined) => {
		const frame = (stack ?? "").split("\n").find((l, i) => i > 1 && l.includes("workers-check-bundle:"));
		const line = frame === undefined ? undefined : Number(/workers-check-bundle:(\d+):/.exec(frame)?.[1]);
		reads.push({ global, module: line === undefined || Number.isNaN(line) ? "(unknown)" : moduleAt(line) });
	};
	vm.runInContext(
		`for (const name of ${JSON.stringify(NODE_GLOBALS)}) Object.defineProperty(globalThis, name, { configurable: true, get() { __record(name, new Error().stack) } })`,
		Object.assign(context, { __record: record })
	);
	const module = { exports: {} };
	try {
		const run = vm.runInContext(`(function (module, exports) {${code}\n})`, context, { filename: "workers-check-bundle" }) as (
			m: unknown,
			e: unknown
		) => void;
		run(module, module.exports);
		return { reads };
	} catch (error) {
		return { error, reads };
	}
};

/** The imports the bundle keeps, each with the module that makes it. */
const keptImports = (metafile: Metafile): ReadonlyArray<{ path: string; kind: string; importer: string }> => {
	const output = Object.values(metafile.outputs)[0]!;
	return output.imports
		.filter((i) => i.external === true)
		.map((i) => {
			const importer = Object.entries(metafile.inputs).find(([, input]) => input.imports.some((x) => x.path === i.path && x.external === true))?.[0];
			return { path: i.path, kind: i.kind, importer: importer === undefined ? "(unknown)" : where(importer) };
		});
};

const isOwnModule = (module: string) => !module.includes("node_modules/");

/** Bundles one entry for workerd and checks it. */
export const checkEntry = async (entry: Entry, budgets: Budgets): Promise<EntryReport> => {
	const failures: Array<string> = [];
	const unresolved = new Map<string, string>();
	let result: Awaited<ReturnType<typeof build>>;
	try {
		result = await build({ ...baseOptions(entry), format: "esm", metafile: true, plugins: [resolvePlugin(unresolved)] });
	} catch (error) {
		const errors = (error as { errors?: ReadonlyArray<{ text: string }> }).errors;
		return { entry, failures: [`does not bundle: ${errors?.map((e) => e.text).join("; ") ?? String(error)}`] };
	}
	const metafile = result.metafile!;
	const kept = keptImports(metafile);

	for (const i of kept) {
		const how = i.kind === "dynamic-import" ? "dynamic import" : i.kind === "require-call" ? "require" : "static import";
		if (isNodeBuiltin(i.path)) {
			if (entry.kind === "clean") failures.push(`imports the Node built-in "${i.path}" (${how}, from ${i.importer})`);
		} else if (unresolved.has(i.path) && !(entry.kind === "node-compat" && OPTIONAL[i.path] !== undefined)) {
			failures.push(`imports "${i.path}", which does not resolve under the workerd conditions (${how}, from ${i.importer})`);
		}
	}

	if (entry.alchemyRuntime === true) {
		const output = Object.values(metafile.outputs)[0]!;
		for (const [file, input] of Object.entries(output.inputs)) {
			const path = `/${file}`;
			if (input.bytesInOutput > 0 && PROVIDER_CODE.some((p) => p.test(path))) {
				failures.push(`holds provider code with __ALCHEMY_RUNTIME__ defined: ${where(file)}`);
			}
		}
	}

	if (entry.kind === "clean" && !kept.some((i) => isNodeBuiltin(i.path))) {
		const cjs = await build({ ...baseOptions(entry), format: "cjs", plugins: [resolvePlugin(new Map())] });
		const { error, reads } = evaluate(cjs.outputFiles![0]!.text);
		if (error !== undefined) failures.push(`throws at import without Node's globals: ${error instanceof Error ? error.message : String(error)}`);
		const own = [...new Set(reads.filter((r) => isOwnModule(r.module)).map((r) => `${r.global} (${r.module})`))];
		for (const read of own) failures.push(`reads the Node global ${read} at import`);
	}

	const report: { gzipKb?: number; withDepsGzipKb?: number } = {};
	if (entry.budget !== undefined) {
		report.gzipKb = await gzipKb(entry, entry.dependencies ?? []);
		report.withDepsGzipKb = await gzipKb(entry, entry.peers ?? []);
		for (const [metric, value] of [
			[`bundle.${entry.budget}.gzip_kB`, report.gzipKb],
			[`bundle.${entry.budget}.with_deps_gzip_kB`, report.withDepsGzipKb],
		] as const) {
			const max = budgets[metric];
			if (max !== undefined && value > max) failures.push(`${metric} is ${value} kB gzipped, over its budget of ${max} kB`);
		}
	}
	return { entry, failures, ...report };
};

// ============================================================================
// The command
// ============================================================================

const BUDGETS = join(root, "packages", "causalog", "bench", "runtime", "budgets.json");

const size = (value: number | undefined, metric: string, budgets: Budgets) =>
	value === undefined ? "" : budgets[metric] === undefined ? ` ${value} kB` : ` ${value}/${budgets[metric]} kB`;

const main = async () => {
	const { entries, skipped, failures: classification } = repositoryEntries();
	const missing = entries.filter((e) => !existsSync(e.file));
	if (missing.length > 0) {
		console.error(`workers-check: missing ${missing.map((e) => relative(root, e.file)).join(", ")}; run \`pnpm build\` first`);
		process.exit(1);
	}
	const budgets = readBudgets(BUDGETS);
	let failed = classification.length;
	for (const f of classification) console.error(`FAIL ${f}`);
	console.log(`workers-check: ${entries.length} entries bundled with the conditions ${WORKERD_CONDITIONS.join(", ")}; budgets from ${relative(root, BUDGETS)}`);
	for (const entry of entries) {
		const report = await checkEntry(entry, budgets);
		const sizes =
			entry.budget === undefined
				? ""
				: ` · gzip${size(report.gzipKb, `bundle.${entry.budget}.gzip_kB`, budgets)}, with deps${size(report.withDepsGzipKb, `bundle.${entry.budget}.with_deps_gzip_kB`, budgets)}`;
		const tag = `${entry.kind}${entry.alchemyRuntime === true ? ", __ALCHEMY_RUNTIME__" : ""}`;
		if (report.failures.length === 0) console.log(`  ok   ${entry.name} (${tag})${sizes}`);
		else {
			failed += report.failures.length;
			console.log(`  FAIL ${entry.name} (${tag})${sizes}`);
			for (const f of report.failures) console.log(`       ${f}`);
		}
	}
	for (const s of skipped) console.log(`  skip ${s}`);
	if (failed > 0) {
		console.error(`workers-check: ${failed} failure(s)`);
		process.exit(1);
	}
	console.log("workers-check: every entry bundles for workerd");
};

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename) await main();
