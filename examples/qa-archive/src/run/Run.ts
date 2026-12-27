/**
 * One stage's run, as a deploy does it: the gate against what the store holds, the schema, the import up to the
 * stage's cutoff, then the manifest. `scripts/stage.ts` is its command line.
 */
import { createHash } from "node:crypto"
import { existsSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { NodeFileSystem } from "@effect/platform-node"
import { PgClient } from "@effect/sql-pg"
import { applyStoreSchema } from "@causalog/postgres"
import { Actor, Deployment, EventStore, type Model } from "causalog"
import { DateTime, Effect, Schema as S } from "effect"
import { Filter } from "../kit.ts"
import { modelAt, registryAt, STAGES } from "../model.ts"
import { Cursors } from "../import/Cursors.ts"
import { importSite, type ImportReport } from "../import/Import.ts"
import { Manifest } from "./Manifest.ts"
import { pgClient, storeLayer, TABLE, type StoreName } from "./Stores.ts"

export interface RunOptions {
	readonly stage: number
	/** The site's unpacked dump. */
	readonly site: string
	readonly store: StoreName
	/** The last date imported (ISO); the stage's own `cutoff` when left out. */
	readonly cutoff?: string
	/** Empty the store, its cursors and its manifest first. SQLite and memory are always fresh. */
	readonly fresh?: boolean
	/** Where the cursors, manifests and the SQLite file are kept (`data`). */
	readonly dataDir?: string
	readonly pgUrl?: string
	readonly tableName?: string
	/** The model to deploy instead of the stage's (the tests' refused stage). */
	readonly model?: Model.Model
	/** Count the store's events and do nothing else. */
	readonly countOnly?: boolean
}

export interface RunOutcome {
	readonly stage: number
	readonly store: StoreName
	readonly cutoff: string
	readonly report: ImportReport
	/** Events in the store after the run. */
	readonly count: number
}

/** The gate refused the stage: nothing ran. */
export class RunRefused extends S.TaggedError<RunRefused>()("RunRefused", {
	stage: S.Number,
	findings: S.Array(S.Any),
	described: S.Array(S.String),
}) {}

/**
 * The name of the store a run writes to, which its cursors, manifest and import report are kept under: `memory`,
 * `sqlite`, or `postgres-<hash>` of the database's host, port, name and table (never its password). Two databases,
 * a local one and Neon's, keep their own.
 */
export const targetOf = (store: StoreName, options: { readonly pgUrl?: string | undefined; readonly tableName?: string | undefined } = {}): string => {
	if (store !== "postgres") return store
	const url = new URL(options.pgUrl ?? "postgres://localhost")
	const where = `${url.hostname}:${url.port || "5432"}${url.pathname}#${options.tableName ?? TABLE}`
	return `postgres-${createHash("sha256").update(where).digest("hex").slice(0, 10)}`
}

/** The stage's own cutoff. */
export const cutoffOf = (n: number): string => STAGES[Math.min(n, STAGES.length) - 1]!.cutoff

const empty: ImportReport = { appended: {}, skipped: {}, seconds: 0, eventsPerSecond: 0 }

/** Every event of the stage's tags in the store. */
const countAll = (n: number) =>
	Effect.gen(function* () {
		const registry = registryAt(n)
		const store = yield* EventStore.for(registry)
		return yield* store.count(Filter.tag(Object.keys(registry.events) as Array<keyof typeof registry.events & string>))
	})

/** Runs one stage on one store. */
export const runStage = (options: RunOptions) =>
	Effect.gen(function* () {
		const data = options.dataDir ?? "data"
		const store = options.store
		const n = options.stage
		const built = Math.min(n, STAGES.length)
		const cutoff = options.cutoff ?? cutoffOf(n)
		const stores = { pgUrl: options.pgUrl ?? process.env["GES_PG_URL"], tableName: options.tableName ?? TABLE, sqliteFile: join(data, "sqlite.db") }
		const target = targetOf(store, stores)
		const files = {
			manifest: join(data, `${target}.manifest.json`),
			cursors: join(data, `${target}.cursors.json`),
			report: join(data, `${target}.import.json`),
			sqlite: stores.sqliteFile,
		}
		const layer = storeLayer(store, built, stores)
		if (options.countOnly === true) {
			const count = yield* countAll(built).pipe(Effect.provide(layer))
			return { stage: n, store, cutoff, report: empty, count } satisfies RunOutcome
		}

		// 1. The gate, against what the store holds: a refusal leaves everything as it was.
		const model = options.model ?? modelAt(n)
		const previous = Manifest.read(files.manifest)
		if (previous !== undefined) {
			const findings = yield* Deployment.check(model, { previous }).pipe(Effect.provide(NodeFileSystem.layer))
			if (findings.length > 0)
				return yield* new RunRefused({ stage: n, findings: [...findings], described: findings.map(Deployment.describeFinding) })
		}

		// Fresh: SQLite and memory always (only Postgres evolves), Postgres when asked.
		const fresh = store !== "postgres" || options.fresh === true
		if (fresh) {
			rmSync(files.cursors, { force: true })
			rmSync(files.manifest, { force: true })
			if (store === "sqlite") for (const suffix of ["", "-wal", "-shm"]) rmSync(`${files.sqlite}${suffix}`, { force: true })
		}

		// 2. The schema: Postgres's applied as a deploy step; SQLite migrates its own file; memory needs none.
		if (store === "postgres")
			yield* Effect.gen(function* () {
				yield* applyStoreSchema({ tableName: stores.tableName })
				if (fresh) {
					const sql = yield* PgClient.PgClient
					yield* sql`DELETE FROM ${sql(stores.tableName)}`
				}
			}).pipe(Effect.provide(pgClient(stores.pgUrl!)))

		// 3. The import, up to the cutoff, from each table's cursor. A store emptied outside the runner (a volume
		// removed) starts over: its cursors would pass over every row.
		if (existsSync(files.cursors) && (yield* countAll(built).pipe(Effect.provide(layer))) === 0) {
			yield* Effect.logWarning(`the store is empty: its cursors (${files.cursors}) are reset`)
			rmSync(files.cursors, { force: true })
		}
		const cursors = store === "memory" ? Cursors.memory() : Cursors.file(files.cursors)
		const { report, count } = yield* Effect.gen(function* () {
			const report = yield* importSite({ dir: options.site, stage: built, cutoff: DateTime.makeUnsafe(cutoff), cursors })
			return { report, count: yield* countAll(built) }
		}).pipe(Actor.asSystem("import"), Effect.provide(layer))

		// 4. The manifest the next stage's gate reads, and the import's report for the benchmarks.
		Manifest.write(files.manifest, model, n)
		writeFileSync(files.report, `${JSON.stringify(report, null, 2)}\n`)
		return { stage: n, store, cutoff, report, count } satisfies RunOutcome
	})
