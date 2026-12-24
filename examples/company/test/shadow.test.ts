// #461 (Q07b): every company query, shadow-read (`Queries.shadow()`), answers as the reference on memory, SQLite
// and Postgres (with `GES_PG_URL`, compose.yaml's Postgres 16 or 17). Under the shadow, `run` answers by its engine
// and by the reference fold and dies when they differ; so a run that succeeds is one whose engines agreed. On SQLite
// and Postgres the four reducer queries are answered by SQL (`query.engine` is "sql"), so the shadow compares two
// engines. The histories are stores.test.ts's: V01's generator, at its seed.
import { PgClient } from "@effect/sql-pg"
import { SqliteClient } from "@effect/sql-sqlite-node"
import { DateTime, Effect, Layer, Option, Redacted, Tracer } from "effect"
import { SqlClient } from "effect/sql"
import * as fc from "fast-check"
import { EventStore, Queries } from "causalog"
import type { StoredEvent } from "causalog"
import { Memory } from "causalog/memory"
import { Postgres } from "@causalog/postgres"
import { Sqlite } from "@causalog/sqlite"
import type { EventStoreReader } from "causalog/store"
import { History } from "@causalog/testing/internal"
import { describe, expect, it } from "vitest"

import { company, queries } from "../src/Company.ts"

const HISTORIES = 20
const SEED = 20261213
const pgUrl = process.env["GES_PG_URL"] || undefined
const pgTable = "company_shadow_reads"

/** The parameter each query takes, and the tag its values are ids of. */
const parameterOf: Readonly<Record<string, readonly [string, keyof typeof company.events & string]>> = {
	CurrentAssignment: ["pkg", "PackageRegistered"],
	Scans: ["pkg", "PackageRegistered"],
	PackageTimeline: ["pkg", "PackageRegistered"],
	CasesAboutScan: ["scan", "PackageScanned"],
	CasesByDepot: ["depot", "DepotOpened"],
	CaseResolution: ["case", "CaseOpened"],
}

const reducerQueries = new Set(["CurrentAssignment", "CasesAboutScan", "CasesByDepot", "CaseResolution"])

/** Option as `{ some }`, DateTime as ISO text: answers compare as JSON. */
const plain = (value: unknown): unknown => {
	if (Option.isOption(value)) return Option.isSome(value) ? { some: plain(value.value) } : null
	if (DateTime.isDateTime(value)) return DateTime.formatIso(value)
	if (Array.isArray(value)) return value.map(plain)
	if (typeof value === "object" && value !== null)
		return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plain(v)]))
	return value
}

/** One run under the shadow: its answer, the reference's, and the engine its `Queries.run` span names. */
interface ShadowRun {
	readonly name: string
	readonly answer: { readonly value: unknown; readonly frontier: unknown }
	readonly reference: { readonly value: unknown; readonly frontier: unknown }
	readonly engine: unknown
}

/**
 * Appends a history, then runs every query at every parameter value it offers under `shadow`, and once more with
 * `{ explain: true }` (the reference engine). The first `Queries.run` span of a shadowed run is the run itself.
 */
const shadowRunsOf = (
	plan: History.HistoryPlan,
	shadow: Layer.Layer<never>
): Effect.Effect<ReadonlyArray<ShadowRun>, unknown, EventStore | EventStoreReader> =>
	Effect.gen(function* () {
		const store = yield* EventStore
		const ids = yield* History.append(History.realise(company, plan))
		const events: Array<StoredEvent<typeof company>> = []
		for (const id of new Set(ids)) events.push((yield* store.getById(id)) as StoredEvent<typeof company>)
		const runs: Array<ShadowRun> = []
		for (const query of queries) {
			const [param, tag] = parameterOf[query.name]!
			for (const event of events.filter((e) => e.tag === tag)) {
				const params = { [param]: event.id } as never
				const spans: Array<Tracer.NativeSpan> = []
				const tracer = Tracer.make({
					span(options) {
						const span = new Tracer.NativeSpan(options)
						if (options.name === "Queries.run") spans.push(span)
						return span
					},
				})
				const answer = yield* Effect.withTracer(Queries.run(query as never, params).pipe(Effect.provide(shadow)), tracer)
				const reference = yield* Queries.run(query as never, params, { explain: true })
				runs.push({
					name: `${query.name}(${event.id})`,
					answer: { value: plain(answer.value), frontier: answer.frontier },
					reference: { value: plain(reference.value), frontier: reference.frontier },
					engine: spans[0]?.attributes.get("query.engine"),
				})
			}
		}
		return runs
	})

const plans = fc.sample(History.accepted(company, { maxEvents: 30, maxRootsPerTag: 2, sharing: 0.7 }).arbitrary, {
	numRuns: HISTORIES,
	seed: SEED,
})

const memory = (plan: History.HistoryPlan, shadow: Layer.Layer<never>) =>
	Effect.runPromise(shadowRunsOf(plan, shadow).pipe(Effect.provide(Memory.layer(company))) as Effect.Effect<ReadonlyArray<ShadowRun>>)

const sqlite = (plan: History.HistoryPlan, shadow: Layer.Layer<never>) =>
	Effect.runPromise(
		shadowRunsOf(plan, shadow).pipe(
			Effect.provide(Sqlite.layer(company).pipe(Layer.provide(SqliteClient.layer({ filename: ":memory:" })))),
			Effect.scoped
		) as Effect.Effect<ReadonlyArray<ShadowRun>>
	)

/** Postgres, on one table emptied before each history. */
const postgres = (plan: History.HistoryPlan, shadow: Layer.Layer<never>) =>
	Effect.runPromise(
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient
			yield* Effect.scoped(Layer.build(Postgres.layer(company, { tableName: pgTable, live: false, migrate: true })))
			yield* sql`DELETE FROM ${sql(pgTable)}`
			return yield* shadowRunsOf(plan, shadow).pipe(
				Effect.provide(Postgres.layer(company, { tableName: pgTable, live: false }))
			)
		}).pipe(Effect.provide(PgClient.layer({ url: Redacted.make(pgUrl!) })), Effect.scoped) as Effect.Effect<
			ReadonlyArray<ShadowRun>
		>
	)

describe("#461: the company's queries, shadow-read", () => {
	it.fails(
		"#461: every company query, shadow-read, answers as the reference on every store",
		async () => {
			// @ts-expect-error #461: not built yet
			const shadow: Layer.Layer<never> = Queries.shadow()
			const stores = [
				{ store: "memory", sql: false, runs: memory },
				{ store: "SQLite", sql: true, runs: sqlite },
				...(pgUrl === undefined ? [] : [{ store: "Postgres", sql: true, runs: postgres }]),
			]
			for (const { store, sql, runs } of stores) {
				let reducerRuns = 0
				for (const [i, plan] of plans.entries())
					for (const run of await runs(plan, shadow)) {
						const where = `${store}, history ${i}: ${run.name}`
						expect(run.answer, where).toEqual(run.reference)
						if (sql && reducerQueries.has(run.name.slice(0, run.name.indexOf("(")))) {
							expect(run.engine, where).toBe("sql")
							reducerRuns++
						}
					}
				if (sql) expect(reducerRuns, store).toBeGreaterThan(HISTORIES)
			}
		},
		60_000
	)
})
