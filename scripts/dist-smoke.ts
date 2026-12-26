#!/usr/bin/env node
/**
 * dist-smoke: the built `causalog` as a consumer sees it (T43). Run after `pnpm build`.
 *
 *   node scripts/dist-smoke.ts
 *
 * 1. Every `exports` path loads by its package name, as ESM (`import`) and as CommonJS (`require`),
 *    in a fresh Node process inside the package (so `causalog/...` resolves through `exports`).
 * 2. In each format, an append against a stale context on the memory store fails with an error that is
 *    `instanceof` the root entry's `OptimisticLockError`: shared classes exist once across entry points.
 * 3. The built @causalog/sqlite (T44a) and @causalog/kv (T31), each loaded the same two ways from its own
 *    package directory, fail a stale append with the core's own `OptimisticLockError`: a store package uses the
 *    core's classes, not copies.
 * 4. The built @causalog/sync (T44b), loaded the same two ways from its own directory: its three entries load,
 *    and its hub, on the memory store, refuses a fetch of an unknown event with the core's own
 *    `EventNotFoundInRemoteError` (the sync ports are the core's, `causalog/sync-ports`, not copies).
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
 *    `@causalog/testing/internal`'s `Report` and `Lock` schemas (`scripts/dts-values.ts`).
 *
 * Plain Node (>= 22.18 strips the types).
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const pkgDir = join(root, "packages", "causalog");
const pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")) as { name: string; exports: Record<string, unknown> };
/** The projection packages (T45b), by directory. */
const PROJECTION = ["projection", "projection-postgres", "projection-postgraphile", "projection-hosting"];
/** The projection packages built as ESM only (effect-qb, which their runtime reaches, ships no CommonJS). */
const ESM_ONLY = new Set(["projection-postgres", "projection-postgraphile", "projection-hosting"]);
if (["causalog", "sqlite", "kv", "sync", ...PROJECTION].some((dir) => !existsSync(join(root, "packages", dir, "dist", "index.js")))) {
	console.error("dist-smoke: the dist of packages/causalog, sqlite, kv, sync or a projection package is missing; run `pnpm build` first");
	process.exit(1);
}

const specifiers = Object.keys(pkg.exports)
	.filter((s) => s !== "./package.json")
	.map((s) => (s === "." ? pkg.name : `${pkg.name}/${s.slice(2)}`));

/** The scenario, given `load(specifier)` for the format under test. */
const scenario = (load: string) => `
const specifiers = ${JSON.stringify(specifiers)}
const modules = {}
for (const s of specifiers) {
	modules[s] = ${load}(s)
	if (Object.keys(modules[s]).length === 0) throw new Error(s + " exports nothing")
}
const { Registry, EventStore, OptimisticLockError } = modules[${JSON.stringify(pkg.name)}]
const { DraftEventChain, makeLineageEventFilter } = modules[${JSON.stringify(`${pkg.name}/store`)}]
const { Memory } = modules[${JSON.stringify(`${pkg.name}/memory`)}]
const { Effect, Schema } = ${load}("effect")
const registry = Registry.define({ Notes: { Note: { payload: { text: Schema.String }, oneFactPer: ["text"] } } })
const note = (text) => DraftEventChain.create(registry).add({ tag: "Note", payload: { text }, backlinks: {} })
const program = Effect.gen(function* () {
	const store = yield* EventStore
	const context = yield* store.captureContext({ notes: makeLineageEventFilter(registry, "Note") })
	yield* store.append(note("first"))
	return yield* Effect.flip(store.append(note("second"), { validatedAgainst: context }))
})
const failure = await Effect.runPromise(program.pipe(Effect.provide(Memory.layer(registry))))
if (!(failure instanceof OptimisticLockError))
	throw new Error("the memory store's failure is not the root's OptimisticLockError: " + String(failure?._tag))
console.log("  " + specifiers.length + " entries load; the memory store throws the root's OptimisticLockError")
`;

/** A store package's scenario: its failure is the core's class (one copy of the core across packages). */
const staleAppend = (load: string, name: string, imports: string, layer: string) => `
const { Registry, EventStore, OptimisticLockError } = ${load}("causalog")
const { DraftEventChain, makeLineageEventFilter } = ${load}("causalog/store")
${imports}
const { Effect, Layer, Schema } = ${load}("effect")
const registry = Registry.define({ Notes: { Note: { payload: { text: Schema.String }, oneFactPer: ["text"] } } })
const note = (text) => DraftEventChain.create(registry).add({ tag: "Note", payload: { text }, backlinks: {} })
const program = Effect.gen(function* () {
	const store = yield* EventStore
	const context = yield* store.captureContext({ notes: makeLineageEventFilter(registry, "Note") })
	yield* store.append(note("first"))
	return yield* Effect.flip(store.append(note("second"), { validatedAgainst: context }))
})
const failure = await Effect.runPromise(program.pipe(Effect.provide(${layer})))
if (!(failure instanceof OptimisticLockError))
	throw new Error("the ${name} store's failure is not the core's OptimisticLockError: " + String(failure?._tag))
console.log("  ${name} throws the core's OptimisticLockError")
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
				`const { Kv, ListenableKeyValueStore } = ${load}("@causalog/kv")`,
				`Kv.layer(registry, { store: ListenableKeyValueStore.memory() })`
			),
	},
];

/** @causalog/sync: its entries load, and its hub fails with the core's own sync errors. */
const syncScenario = (load: string) => `
const sync = ${load}("@causalog/sync")
const { SyncServer } = ${load}("@causalog/sync/hub")
const device = ${load}("@causalog/sync/device")
for (const [name, m] of [["@causalog/sync", sync], ["@causalog/sync/device", device]])
	if (Object.keys(m).length === 0) throw new Error(name + " exports nothing")
const { Registry } = ${load}("causalog")
const { hashEvent } = ${load}("causalog/store/authoring")
const { Memory } = ${load}("causalog/memory")
const { EventNotFoundInRemoteError } = ${load}("causalog/sync-ports")
const { toWireEventId } = ${load}("causalog/internal")
const { DateTime, Effect, Layer, Schema } = ${load}("effect")
const registry = Registry.define({ Notes: { Note: { payload: { text: Schema.String }, oneFactPer: ["text"] } } })
const eventId = toWireEventId(hashEvent({ tag: "Note", payload: { text: "absent" }, backlinks: {}, occurredAt: DateTime.makeUnsafe(0) }))
const program = Effect.gen(function* () {
	const hub = yield* SyncServer.SyncServer
	return yield* Effect.flip(hub.fetchEvent({ eventId }))
})
const failure = await Effect.runPromise(
	program.pipe(Effect.provide(SyncServer.SyncServerLive.pipe(Layer.provide(Memory.layer(registry)))))
)
if (!(failure instanceof EventNotFoundInRemoteError))
	throw new Error("the sync hub's failure is not the core's EventNotFoundInRemoteError: " + String(failure?._tag))
console.log("  @causalog/sync: 3 entries load; its hub throws the core's EventNotFoundInRemoteError")
`;

/** A projection package's entries, as specifiers, from its own `package.json`. */
const entriesOf = (dir: string): Array<string> => {
	const p = JSON.parse(readFileSync(join(root, "packages", dir, "package.json"), "utf8")) as { name: string; exports: Record<string, unknown> };
	return Object.keys(p.exports)
		.filter((s) => s !== "./package.json")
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
	execFileSync(join(root, "node_modules", ".bin", "tsgo"), ["-p", join(root, "packages", "testing", "test-dist", "tsconfig.json")], {
		stdio: "inherit",
	});
	console.log("  @causalog/testing/internal's Report and Lock schemas are values");
} catch {
	console.error("\ndist-smoke: failed");
	process.exit(1);
}
console.log("\ndist-smoke: ok");
