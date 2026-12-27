/**
 * The stage's benchmarks on one store: every case cold, warm and with the fold cache, written to
 * `results/stage-<n>/<store>.json` and the stage's README.
 *
 *   node bench/run.ts --stage 1 --store postgres|sqlite|memory [--site data/coffee] [--out results/stage-1/]
 *
 * Postgres and SQLite read what `scripts/stage.ts` imported (and its report, `data/<target>.import.json`); memory
 * imports the site itself first.
 */
import { execSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { cpus, release, type } from "node:os"
import { basename, join } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { PgClient } from "@effect/sql-pg"
import { Actor, Queries } from "causalog"
import { DateTime, Effect, Exit, Layer, Scope } from "effect"
import { Cursors } from "../src/import/Cursors.ts"
import { importSite, type ImportReport } from "../src/import/Import.ts"
import { cutoffOf, targetOf } from "../src/run/Run.ts"
import { pgClient, storeLayer, TABLE, type StoreName } from "../src/run/Stores.ts"
import { withQueryRuns, type CacheOutcome } from "../src/Spans.ts"
import { cases as casesOf, sampleOf, type Case, type CaseQueries } from "./cases.ts"
import { write, type Report, type Row } from "./report.ts"
import { percentile } from "./stats.ts"

export interface BenchOptions {
	readonly stage: number
	readonly store: StoreName
	readonly site: string
	readonly cutoff?: string
	readonly out?: string
	readonly dataDir?: string
	readonly pgUrl?: string
	/** Timed runs per mode after the first (20). */
	readonly runs?: number
	readonly queries?: CaseQueries
}

const tagOf = (exit: Exit.Exit<unknown, unknown>): string => {
	if (Exit.isSuccess(exit)) return "ok"
	const reason = exit.cause.reasons[0]
	const error = reason?._tag === "Fail" ? reason.error : reason?._tag === "Die" ? reason.defect : undefined
	return typeof error === "object" && error !== null && "_tag" in error ? String(error._tag) : "failed"
}

/** Runs `run` once under `context`: its time, its answer's events, the fold cache's outcome, or why it failed. */
const once = (run: Case["run"], context: Layer.Layer<any>) =>
	Effect.gen(function* () {
		const t0 = performance.now()
		const [exit, spans] = yield* withQueryRuns(Effect.exit(Effect.provide(run, context)))
		return { ms: performance.now() - t0, exit, cache: spans.at(-1)?.cache }
	})

const modeRow = (c: Case, mode: Row["mode"], samples: ReadonlyArray<{ ms: number; exit: Exit.Exit<number, unknown>; cache: CacheOutcome | undefined }>): Row => {
	const failed = samples.find((s) => Exit.isFailure(s.exit))
	const base = { label: c.label, query: c.query, kind: c.kind, mode, runs: samples.length }
	if (failed !== undefined) return { ...base, p50: null, p99: null, outcome: tagOf(failed.exit) }
	const times = samples.map((s) => s.ms)
	const last = samples.at(-1)!
	return {
		...base,
		p50: percentile(times, 0.5),
		p99: percentile(times, 0.99),
		outcome: "ok",
		...(mode === "cached" && last.cache !== undefined ? { cache: last.cache } : {}),
		...(Exit.isSuccess(last.exit) ? { events: last.exit.value } : {}),
	}
}

const machine = (postgres?: string) => ({
	os: `${type()} ${release()}`,
	cpus: `${cpus().length}× ${cpus()[0]?.model.trim() ?? "?"}`,
	node: process.version,
	...(postgres === undefined ? {} : { postgres }),
})

const commit = () => {
	try {
		return execSync("git rev-parse HEAD", { encoding: "utf8" }).trim()
	} catch {
		return "unknown"
	}
}

/** The benchmarks of one stage on one store. */
export const runBench = (options: BenchOptions) =>
	Effect.scoped(
		Effect.gen(function* () {
			const n = options.stage
			const store = options.store
			const data = options.dataDir ?? "data"
			const cutoff = options.cutoff ?? cutoffOf(n)
			const runs = options.runs ?? 20
			const pgUrl = options.pgUrl ?? process.env["GES_PG_URL"]
			const layerOf = () => storeLayer(store, n, { pgUrl, tableName: TABLE, sqliteFile: join(data, "sqlite.db") })
			const scope = yield* Scope.Scope
			const shared = Layer.succeedContext(yield* Layer.buildWithScope(layerOf(), scope))

			let imported: ImportReport | undefined
			if (store === "memory")
				imported = yield* importSite({ dir: options.site, stage: n, cutoff: DateTime.makeUnsafe(cutoff), cursors: Cursors.memory() }).pipe(
					Actor.asSystem("import"),
					Effect.provide(shared)
				)
			else {
				const file = join(data, `${targetOf(store, { pgUrl, tableName: TABLE })}.import.json`)
				imported = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as ImportReport) : undefined
			}
			const postgres =
				store === "postgres"
					? yield* Effect.gen(function* () {
							const sql = yield* PgClient.PgClient
							const [row] = yield* sql<{ version: string }>`SELECT version()`
							return row?.version.split(" ").slice(0, 2).join(" ")
						}).pipe(Effect.provide(pgClient(pgUrl!)), Effect.orElseSucceed(() => undefined))
					: undefined

			const sample = yield* sampleOf(n).pipe(Effect.provide(shared))
			const cases = casesOf(n, sample, options.queries)
			const rows: Array<Row> = []
			for (const c of cases) {
				// Cold: the first run on a new store layer (on memory, the first run of the case on the store just filled).
				const cold =
					store === "memory"
						? yield* once(c.run, shared)
						: yield* Effect.scoped(Effect.gen(function* () {
								const fresh = Layer.succeedContext(yield* Layer.build(layerOf()))
								return yield* once(c.run, fresh)
							}))
				rows.push(modeRow(c, "cold", [cold]))
				const warm = []
				for (let i = 0; i < runs; i++) warm.push(yield* once(c.run, shared))
				rows.push(modeRow(c, "warm", warm))
				// Cached: one fold cache for the case, primed once.
				const cache = Layer.succeedContext(yield* Layer.build(Queries.FoldCache.layerMemory()))
				const withCache = Layer.merge(shared, cache)
				yield* once(c.run, withCache)
				const cached = []
				for (let i = 0; i < runs; i++) cached.push(yield* once(c.run, withCache))
				rows.push(modeRow(c, "cached", cached))
			}

			const report: Report = {
				header: {
					stage: n,
					store,
					fresh: store !== "postgres",
					site: basename(options.site),
					cutoff,
					commit: commit(),
					machine: machine(postgres),
					...(imported === undefined ? {} : { import: imported }),
					at: new Date().toISOString(),
				},
				cases: cases.map((c) => ({ label: c.label, kind: c.kind })),
				rows,
			}
			write(options.out ?? `results/stage-${n}`, report)
			return report
		})
	)

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const { values } = parseArgs({
		options: {
			stage: { type: "string", default: "1" },
			store: { type: "string", default: "postgres" },
			site: { type: "string", default: "data/coffee" },
			out: { type: "string" },
			runs: { type: "string", default: "20" },
		},
	})
	const report = await Effect.runPromise(
		runBench({
			stage: Number(values.stage),
			store: values.store as StoreName,
			site: values.site,
			runs: Number(values.runs),
			...(values.out === undefined ? {} : { out: values.out }),
		})
	)
	console.log(`${report.rows.length} rows written for ${report.header.store}`)
}
