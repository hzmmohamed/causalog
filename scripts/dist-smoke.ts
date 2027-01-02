#!/usr/bin/env node
/**
 * dist-smoke: the built `causalog` as a consumer sees it (T43). Run after `pnpm build`.
 *
 *   node scripts/dist-smoke.ts
 *
 * 1. Every `exports` path loads by its package name, as ESM (`import`) and as CommonJS (`require`),
 *    in a fresh Node process inside the package (so `causalog/...` resolves through `exports`).
 * 2. In each format, an append against a stale context on the memory store fails with an error that is
 *    `instanceof` the store entry's `ContextChanged`: shared classes exist once across entry points.
 * 3. The built @causalog/sqlite (T44a) and @causalog/kv (T31), each loaded the same two ways from its own
 *    package directory, fail a stale append with the core's own `ContextChanged`: a store package uses the
 *    core's classes, not copies.
 * 4. The built @causalog/sync (T44b), loaded the same two ways from its own directory: its three entries load,
 *    and its hub, on the memory store, refuses a fetch of an unknown event with the core's own
 *    `EventNotFound` (the sync ports use the core's errors, not copies).
 * 4a. The built @causalog/do (C02), loaded the same two ways from its own directory: its root gives the limits
 *    and no Node built-in's code, its `./testing` shim stores a row and refuses a `BEGIN` and 101 bound parameters,
 *    and its `./sync` entry (C11) makes a hub over `@causalog/sync`.
 * 5. The built projection packages (T45b), each loaded from its own directory: every entry of `@causalog/projection`
 *    (both ways), `-postgres`, `-postgraphile` and `-hosting` (as ESM: they ship no CommonJS, since effect-qb ships
 *    none) loads and exports namespaces only, and the modules they share exist once (`@causalog/projection-postgres`'s `Parse.DdlUnparsable` is the pure package's
 *    `Ddl.DdlUnparsable`, and `@causalog/projection-postgraphile`'s `SmartTags` are projection-postgres's).
 * 6. effect-qb is an optional peer: with it unresolvable (a resolve hook), the roots of `@causalog/projection-postgres`,
 *    `-postgraphile` and `-hosting` load, and a projector table declared as a DDL string is declared and stored;
 *    `@causalog/projection-postgres/qb` fails to load, the control.
 * 7. `test-dist/legacy-imports.ts` compiles against the built types: importing a sync, lease,
 *    replicator, push-scheduler, projector or display-alias symbol from any entry fails to compile; and a schema a
 *    namespace re-exports (`Actor.Digest`) is a value. `packages/testing/test-dist/` checks the same of
 *    `@causalog/testing/internal`'s `Report` and `Lock` schemas. `test-dist/credential/` compiles a consumer
 *    with `skipLibCheck: false`: a credential's type is `Authentication.AnyCredential` in the published declarations.
 * 8. A library outside the workspace that emits its own declarations (`declaration: true`, `emitDeclarationOnly`)
 *    exports a kit, a model, an Api and a confirmation built from the built packages, and every type its
 *    declarations name is named by a package (`causalog`, `causalog/types/Command`, `@causalog/api`, `effect/…`):
 *    none by a relative path into a `dist` (#584). It is installed as a user's would be, through `node_modules`.
 * 9. The CommonJS declarations (`scripts/dts-values.ts`): in each package that publishes `.d.cts` files, every
 *    `.d.ts` under `dist` has its `.d.cts` twin, and every relative import of a `.d.cts` names a `.cjs` file whose
 *    `.d.cts` is there (a `.js` one would reach the ESM tree, which a consumer with `skipLibCheck` never notices). A
 *    package published as ESM only ships no `.d.cts`. Only the code's specifiers count: a JSDoc example may import
 *    `./library.js` (`node --test scripts/dts-values.test.ts`).
 *
 * Plain Node (>= 22.18 strips the types).
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { commonJsDeclarationProblems } from "./dts-values.ts";

const root = resolve(import.meta.dirname, "..");
const pkgDir = join(root, "packages", "causalog");
const pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")) as { name: string; exports: Record<string, unknown> };
/** The projection packages (T45b), by directory. */
const PROJECTION = ["projection", "projection-postgres", "projection-postgraphile", "projection-hosting"];
/** The projection packages built as ESM only (effect-qb, which their runtime reaches, ships no CommonJS). */
const ESM_ONLY = new Set(["projection-postgres", "projection-postgraphile", "projection-hosting"]);
if (["causalog", "sqlite", "kv", "sync", "do", ...PROJECTION].some((dir) => !existsSync(join(root, "packages", dir, "dist", "index.js")))) {
	console.error("dist-smoke: the dist of packages/causalog, sqlite, kv, sync, do or a projection package is missing; run `pnpm build` first");
	process.exit(1);
}

// A pattern (`./types/*`) publishes declarations only: nothing to load.
const specifiers = Object.keys(pkg.exports)
	.filter((s) => s !== "./package.json" && !s.includes("*"))
	.map((s) => (s === "." ? pkg.name : `${pkg.name}/${s.slice(2)}`));

/** The scenario, given `load(specifier)` for the format under test. */
const scenario = (load: string) => `
const specifiers = ${JSON.stringify(specifiers)}
const modules = {}
for (const s of specifiers) {
	modules[s] = ${load}(s)
	if (Object.keys(modules[s]).length === 0) throw new Error(s + " exports nothing")
}
const { Registry, EventStore } = modules[${JSON.stringify(pkg.name)}]
const { ContextChanged, DraftEventChain, makeLineageEventFilter } = modules[${JSON.stringify(`${pkg.name}/store`)}]
const { Memory } = modules[${JSON.stringify(`${pkg.name}/memory`)}]
const { Effect, Schema } = ${load}("effect")
const registry = Registry.define({ Notes: { Note: { payload: { text: Schema.String }, oneFactPer: ["text"] } } })
const note = (text) => DraftEventChain.make(registry).add({ tag: "Note", payload: { text }, backlinks: {} })
const program = Effect.gen(function* () {
	const store = yield* EventStore
	const context = yield* store.captureContext({ notes: makeLineageEventFilter(registry, "Note") })
	yield* store.append(note("first"))
	return yield* Effect.flip(store.append(note("second"), { validatedAgainst: context }))
})
const failure = await Effect.runPromise(program.pipe(Effect.provide(Memory.layer(registry))))
if (!(failure instanceof ContextChanged))
	throw new Error("the memory store's failure is not the store entry's ContextChanged: " + String(failure?._tag))
console.log("  " + specifiers.length + " entries load; the memory store throws the store entry's ContextChanged")
`;

/** A store package's scenario: its failure is the core's class (one copy of the core across packages). */
const staleAppend = (load: string, name: string, imports: string, layer: string) => `
const { Registry, EventStore } = ${load}("causalog")
const { ContextChanged, DraftEventChain, makeLineageEventFilter } = ${load}("causalog/store")
${imports}
const { Effect, Layer, Schema } = ${load}("effect")
const registry = Registry.define({ Notes: { Note: { payload: { text: Schema.String }, oneFactPer: ["text"] } } })
const note = (text) => DraftEventChain.make(registry).add({ tag: "Note", payload: { text }, backlinks: {} })
const program = Effect.gen(function* () {
	const store = yield* EventStore
	const context = yield* store.captureContext({ notes: makeLineageEventFilter(registry, "Note") })
	yield* store.append(note("first"))
	return yield* Effect.flip(store.append(note("second"), { validatedAgainst: context }))
})
const failure = await Effect.runPromise(program.pipe(Effect.provide(${layer})))
if (!(failure instanceof ContextChanged))
	throw new Error("the ${name} store's failure is not the core's ContextChanged: " + String(failure?._tag))
console.log("  ${name} throws the core's ContextChanged")
`;

/** The store packages: each loaded from its own directory. */
const stores = [
	{
		dir: join(root, "packages", "sqlite"),
		scenario: (load: string) =>
			staleAppend(
				load,
				"@causalog/sqlite",
				`const { Sqlite } = ${load}("@causalog/sqlite")\nconst { SqliteClient } = ${load}("@effect/sql-sqlite-node")`,
				`Sqlite.layer(registry).pipe(Layer.provide(SqliteClient.layer({ filename: ":memory:" })))`
			),
	},
	{
		dir: join(root, "packages", "kv"),
		scenario: (load: string) =>
			staleAppend(
				load,
				"@causalog/kv",
				`const { Kv } = ${load}("@causalog/kv")`,
				`Kv.layer(registry, { backing: Kv.Backing.memory() })`
			),
	},
];

/** @causalog/sync: its entries load, and its hub fails with the core's own sync errors. */
const syncScenario = (load: string) => `
const sync = ${load}("@causalog/sync")
const { BackupSafe, Sync, SyncServer } = ${load}("@causalog/sync/hub")
const device = ${load}("@causalog/sync/device")
for (const [name, m] of [["@causalog/sync", sync], ["@causalog/sync/device", device]])
	if (Object.keys(m).length === 0) throw new Error(name + " exports nothing")
const { EventNotFound, Registry } = ${load}("causalog")
const { hashEvent } = ${load}("causalog/store/authoring")
const { Memory } = ${load}("causalog/memory")
const { toWireEventId } = ${load}("causalog/internal")
const { DateTime, Effect, Layer, Schema } = ${load}("effect")
const registry = Registry.define({ Notes: { Note: { payload: { text: Schema.String }, oneFactPer: ["text"] } } })
const eventId = toWireEventId(hashEvent({ tag: "Note", payload: { text: "absent" }, backlinks: {}, occurredAt: DateTime.makeUnsafe(0) }))
const program = Effect.gen(function* () {
	const hub = yield* SyncServer.SyncServer
	return yield* Effect.flip(hub.fetchEvent({ eventId }))
})
const failure = await Effect.runPromise(
	program.pipe(Effect.provide(Sync.layerHubTrusted({ backupSafe: BackupSafe.atHead }).pipe(Layer.provide(Memory.layer(registry)))))
)
if (!(failure instanceof EventNotFound))
	throw new Error("the sync hub's failure is not the core's EventNotFound: " + String(failure?._tag))
console.log("  @causalog/sync: 3 entries load; its hub throws the core's EventNotFound")
`;

/** @causalog/do: its root gives the limits, and its shim stores, reads and refuses as a Durable Object does. */
const doScenario = (load: string) => `
const { Limits } = ${load}("@causalog/do")
if (Limits.boundParameters !== 100 || Limits.statementBytes !== 100000) throw new Error("@causalog/do's limits are " + JSON.stringify(Limits))
const { DurableObjectStorage } = ${load}("@causalog/do/testing")
const storage = DurableObjectStorage.make()
storage.sql.exec("CREATE TABLE parcels (id TEXT, label BLOB)")
storage.transactionSync(() => storage.sql.exec("INSERT INTO parcels VALUES (?, ?)", "p1", new Uint8Array([1, 2]).buffer))
const row = storage.sql.exec("SELECT id, label FROM parcels").one()
if (row.id !== "p1" || !(row.label instanceof ArrayBuffer)) throw new Error("the shim read back " + JSON.stringify(row))
const refuses = (f) => { try { f() } catch { return true } return false }
if (!refuses(() => storage.sql.exec("BEGIN"))) throw new Error("the shim ran BEGIN")
if (!refuses(() => storage.sql.exec("SELECT 1", ...Array.from({ length: 101 }, () => 1)))) throw new Error("the shim bound 101 parameters")
storage.close()
const { SyncHub } = ${load}("@causalog/do/sync")
const { BackupSafe: DoBackupSafe, Receive: DoReceive, Admission: DoAdmission } = ${load}("@causalog/sync/hub")
const { Registry: DoRegistry } = ${load}("causalog")
const doRegistry = DoRegistry.define({})
const doHub = SyncHub.make(doRegistry, {
	admit: DoAdmission.make(doRegistry, { standing: () => undefined }),
	receive: DoReceive.everything,
	backupSafe: DoBackupSafe.atHead,
})
if (typeof doHub.fetch !== "function") throw new Error("@causalog/do/sync's hub has no fetch")
console.log("  @causalog/do: its root gives the limits; its shim stores a row and refuses BEGIN and 101 parameters; ./sync makes a hub")
`;

/** A projection package's entries, as specifiers, from its own `package.json`. */
const entriesOf = (dir: string): Array<string> => {
	const p = JSON.parse(readFileSync(join(root, "packages", dir, "package.json"), "utf8")) as { name: string; exports: Record<string, unknown> };
	return Object.keys(p.exports)
		.filter((s) => s !== "./package.json" && !s.includes("*"))
		.map((s) => (s === "." ? p.name : `${p.name}/${s.slice(2)}`));
};

/** A projection package: its entries load and export only namespaces (but `./testing`, its harness, and `./internal`). */
const projectionScenario = (dir: string) => (load: string) => `
const isNamespace = (v) => typeof v === "object" && v !== null && Object.keys(v).length > 0
for (const s of ${JSON.stringify(entriesOf(dir))}) {
	const m = ${load}(s)
	if (Object.keys(m).length === 0) throw new Error(s + " exports nothing")
	if (!s.endsWith("/testing") && !s.endsWith("/internal")) {
		const free = Object.keys(m).filter((name) => name !== "default" && !isNamespace(m[name]))
		if (free.length > 0) throw new Error(s + " exports " + free.join(", ") + " outside a namespace")
	}
}
${
	dir === "projection-postgres"
		? `const { Parse } = ${load}("@causalog/projection-postgres")
const { Ddl } = ${load}("@causalog/projection")
if (Parse.DdlUnparsable !== Ddl.DdlUnparsable) throw new Error("@causalog/projection-postgres has its own copy of DdlUnparsable")`
		: dir === "projection-postgraphile"
			? `const { SmartTags } = ${load}("@causalog/projection-postgraphile")
const kit = ${load}("@causalog/projection-postgres/internal")
if (SmartTags.lint !== kit.lint) throw new Error("@causalog/projection-postgraphile has its own copy of the smart tags")`
			: ""
}
console.log("  @causalog/${dir}: ${entriesOf(dir).length} entr${entriesOf(dir).length === 1 ? "y loads" : "ies load"}, namespaces only")
`;

/** Hides effect-qb from the process: any specifier naming it fails to resolve, as if it were not installed. */
const withoutEffectQb = `
import { registerHooks } from "node:module"
registerHooks({
	resolve(specifier, context, next) {
		if (specifier === "effect-qb" || specifier.startsWith("effect-qb/")) {
			throw Object.assign(new Error("Cannot find package '" + specifier + "' (hidden by dist-smoke)"), { code: "ERR_MODULE_NOT_FOUND" })
		}
		return next(specifier, context)
	},
})
`;

const noEffectQb = (dir: string): string => {
	const pkg = `@causalog/${dir}`;
	const body =
		dir === "projection-postgres"
			? `const { Declaration, Tombstone } = await import("${pkg}")
await import("${pkg}/internal")
const { Ddl } = await import("@causalog/projection")
const { Effect } = await import("effect")
const declaration = await Effect.runPromise(Declaration.declare([
	Declaration.table("things", Ddl.ddl\`CREATE TABLE things (id TEXT PRIMARY KEY, name TEXT NOT NULL)\`, { lww: ["name"] }),
]))
if (declaration.problems.length > 0) throw new Error("the DDL declaration has problems: " + JSON.stringify(declaration.problems))
const physical = await Effect.runPromise(Tombstone.physical(declaration))
if (physical.tables[0]?.name !== "things__rows") throw new Error("the stored table is " + physical.tables[0]?.name)
const qb = await import("${pkg}/qb").then(() => "loaded", (e) => e.code)
if (qb !== "ERR_MODULE_NOT_FOUND") throw new Error("${pkg}/qb loaded without effect-qb: the hook hides nothing (" + qb + ")")
console.log("  ${pkg}: its root and ./internal load and declare a DDL table without effect-qb; ./qb needs it")`
			: `await import("${pkg}")
console.log("  ${pkg}: loads without effect-qb")`;
	return withoutEffectQb + body;
};

const run = (format: "esm" | "cjs") => {
	console.log(`${format}:`);
	const body =
		format === "esm"
			? scenario("await import")
			: `(async () => {${scenario("require")}})().catch((e) => { console.error(e); process.exit(1) })`;
	const args = format === "esm" ? ["--input-type=module", "-e", body] : ["--input-type=commonjs", "-e", body];
	execFileSync(process.execPath, args, { cwd: pkgDir, stdio: "inherit" });
	for (const store of [
		...stores,
		{ dir: join(root, "packages", "sync"), scenario: syncScenario },
		{ dir: join(root, "packages", "do"), scenario: doScenario },
		...PROJECTION.filter((dir) => format === "esm" || !ESM_ONLY.has(dir)).map((dir) => ({
			dir: join(root, "packages", dir),
			scenario: projectionScenario(dir),
		})),
	]) {
		const storeBody =
			format === "esm"
				? store.scenario("await import")
				: `(async () => {${store.scenario("require")}})().catch((e) => { console.error(e); process.exit(1) })`;
		execFileSync(process.execPath, [format === "esm" ? "--input-type=module" : "--input-type=commonjs", "-e", storeBody], {
			cwd: store.dir,
			stdio: "inherit",
		});
	}
};

/** The library of step 8: what the guide teaches a library to export. */
const library = `import { Schema as S } from "effect"
import { Model, Registry } from "causalog"
import { Api } from "@causalog/api"

export const library = Registry.define({
	Catalog: {
		BookAdded: { payload: { title: S.String, isbn: S.String }, oneFactPer: ["isbn"] },
	},
})

export const { Command, Query, Filter, Id } = Model.kit(library)

export const AddBook = Command.record("BookAdded", { offline: true })

export const Titles = Query.make("Titles", {
	description: "The catalogue's titles.",
	params: {},
	sources: () => Filter.tag("BookAdded"),
	fold: (f) => f.list((event) => event.payload.title),
	bound: { events: 1_000 },
})

export const Library = Model.make("Library", { events: library, commands: [AddBook], queries: [Titles], rules: [] })

export const LibraryApi = Api.make(Library, { expose: { commands: [AddBook], queries: [Titles] } })

export const confirmAdd = (id: string) => Api.confirm(LibraryApi, id)
`;

/** Step 8: emits the library's declarations, outside the workspace's packages; the specifiers that are not a package's. */
const emitLibrary = (): ReadonlyArray<string> => {
	const dir = join(root, "build", "dist-smoke-declarations");
	rmSync(dir, { recursive: true, force: true });
	const link = (name: string, target: string) => {
		mkdirSync(dirname(join(dir, "node_modules", name)), { recursive: true });
		symlinkSync(target, join(dir, "node_modules", name), "dir");
	};
	link("causalog", pkgDir);
	link("@causalog/api", join(root, "packages", "api"));
	link("effect", realpathSync(join(pkgDir, "node_modules", "effect")));
	writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "library", type: "module" }));
	writeFileSync(join(dir, "library.ts"), library);
	const compilerOptions = {
		strict: true,
		declaration: true,
		emitDeclarationOnly: true,
		outDir: "out",
		module: "NodeNext",
		moduleResolution: "NodeNext",
		target: "ES2022",
		lib: ["ES2022", "DOM"],
		types: [],
		skipLibCheck: true,
	};
	writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions, include: ["library.ts"] }));
	const emitted = spawnSync(join(root, "node_modules", ".bin", "tsgo"), ["-p", join(dir, "tsconfig.json")], { cwd: dir, encoding: "utf8" });
	if (emitted.status !== 0) throw new Error(`the library's declarations do not emit:\n${emitted.stdout}${emitted.stderr}`);
	return readdirSync(join(dir, "out"))
		.filter((f) => f.endsWith(".d.ts"))
		.flatMap((f) => [...readFileSync(join(dir, "out", f), "utf8").matchAll(/import\("([^"]+)"\)/g)].map((m) => m[1]!))
		.filter((s) => !/^(causalog|@causalog\/api|effect)(\/|$)/.test(s) || s.includes("node_modules") || s.includes("dist/"));
};

try {
	run("esm");
	run("cjs");
	console.log("without effect-qb:");
	for (const dir of ["projection-postgres", "projection-postgraphile", "projection-hosting"]) {
		execFileSync(process.execPath, ["--input-type=module", "-e", noEffectQb(dir)], { cwd: join(root, "packages", dir), stdio: "inherit" });
	}
	console.log("types:");
	execFileSync(join(root, "node_modules", ".bin", "tsgo"), ["-p", join(pkgDir, "test-dist", "tsconfig.json")], { stdio: "inherit" });
	console.log("  no published entry exports a sync or projector symbol");
	execFileSync(join(root, "node_modules", ".bin", "tsgo"), ["-p", join(pkgDir, "test-dist", "credential", "tsconfig.json")], { stdio: "inherit" });
	console.log("  a consumer with skipLibCheck false writes a credential's type as Authentication.AnyCredential");
	execFileSync(join(root, "node_modules", ".bin", "tsgo"), ["-p", join(root, "packages", "testing", "test-dist", "tsconfig.json")], {
		stdio: "inherit",
	});
	console.log("  @causalog/testing/internal's Report and Lock schemas are values");
	const unnamed = emitLibrary();
	if (unnamed.length > 0) throw new Error(`the library's declarations name types by path: ${[...new Set(unnamed)].join(", ")}`);
	console.log("  a library that emits declarations exports its kit, model and Api, each type named by a package");
	const cjs = commonJsDeclarationProblems(join(root, "packages"));
	if (cjs.length > 0) throw new Error(`the CommonJS declarations are wrong:\n  ${cjs.join("\n  ")}`);
	console.log("  every .d.cts imports .cjs twins that are there; the ESM-only packages ship none");
} catch (e) {
	if (e instanceof Error && !("status" in e)) console.error(e.message);
	console.error("\ndist-smoke: failed");
	process.exit(1);
}
console.log("\ndist-smoke: ok");
