// QL03a: the company's queries answer the same on memory, SQLite and Postgres (with `GES_PG_URL`, compose.yaml's
// Postgres 16 or 17). The four reducer queries run as one SQL statement on SQLite and Postgres (`ReducerSql`) and in
// process on memory; three of them, and CaseResolution, have template sources (QL05), which QL05 never ran on
// Postgres. Each store reads the same generated histories (V01's generator, events claiming an `occurredAt` before
// their parents' included) and answers every query at every parameter value a history offers.
import { PgClient } from "@effect/sql-pg"
import { SqliteClient } from "@effect/sql-sqlite-node"
import { DateTime, Effect, Layer, Option, Redacted } from "effect"
import { SqlClient } from "effect/sql"
import * as fc from "fast-check"
import { EventStore, Queries } from "graph-eventstore"
import type { StoredEvent } from "graph-eventstore"
import { Memory } from "graph-eventstore/memory"
import { Postgres } from "graph-eventstore-postgres"
import { Sqlite } from "graph-eventstore-sqlite"
import { ReducerSql } from "graph-eventstore/store"
import type { EventStoreReader } from "graph-eventstore/store"
import { History } from "graph-eventstore-testing/laws"
import { beforeAll, describe, expect, it } from "vitest"

import { company, queries } from "../src/Company.ts"

const HISTORIES = 40
const SEED = 20261213
const pgUrl = process.env["GES_PG_URL"] || undefined
const pgTable = "company_reducer_stores"

/** The parameter each query takes, and the tag its values are ids of. */
const parameterOf: Readonly<Record<string, readonly [string, keyof typeof company.events & string]>> = {
	CurrentAssignment: ["pkg", "PackageRegistered"],
	Scans: ["pkg", "PackageRegistered"],
	PackageTimeline: ["pkg", "PackageRegistered"],
	CasesAboutScan: ["scan", "PackageScanned"],
	CasesByDepot: ["depot", "DepotOpened"],
	CaseResolution: ["case", "CaseOpened"],
}

/** Option as `{ some }`, DateTime as ISO text: answers compare as JSON. */
const plain = (value: unknown): unknown => {
	if (Option.isOption(value)) return Option.isSome(value) ? { some: plain(value.value) } : null
	if (DateTime.isDateTime(value)) return DateTime.formatIso(value)
	if (Array.isArray(value)) return value.map(plain)
	if (typeof value === "object" && value !== null)
		return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plain(v)]))
	return value
}

/** Every answer of a history, by `query(param)`, and whether the store answered reducers in SQL. */
interface Answers {
	readonly answers: Readonly<Record<string, unknown>>
	readonly sql: boolean
}

const answersOf = (plan: History.HistoryPlan): Effect.Effect<Answers, unknown, EventStore | EventStoreReader> =>
	Effect.gen(function* () {
		const store = yield* EventStore
		const ids = yield* History.append(History.realise(company, plan))
		const events: Array<StoredEvent<typeof company>> = []
		for (const id of new Set(ids)) events.push((yield* store.getById(id)) as StoredEvent<typeof company>)
		const answers: Record<string, unknown> = {}
		for (const query of queries) {
			const [param, tag] = parameterOf[query.name]!
			for (const event of events.filter((e) => e.tag === tag))
				answers[`${query.name}(${event.id})`] = plain(
					(yield* Queries.run(query as never, { [param]: event.id } as never)).value
				)
		}
		return { answers, sql: Option.isSome(yield* Effect.serviceOption(ReducerSql)) }
	})

const plans = fc.sample(History.accepted(company, { maxEvents: 30, maxRootsPerTag: 2, sharing: 0.7 }).arbitrary, {
	numRuns: HISTORIES,
	seed: SEED,
})

const memory = (plan: History.HistoryPlan) => Effect.runPromise(answersOf(plan).pipe(Effect.provide(Memory.layer(company))))

const sqlite = (plan: History.HistoryPlan) =>
	Effect.runPromise(
		answersOf(plan).pipe(
			Effect.provide(Sqlite.layer(company).pipe(Layer.provide(SqliteClient.layer({ filename: ":memory:" })))),
			Effect.scoped
		) as Effect.Effect<Answers>
	)

/** Postgres, on one table emptied before each history. */
const postgres = (plan: History.HistoryPlan) =>
	Effect.runPromise(
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient
			yield* Effect.scoped(Layer.build(Postgres.layer(company, { tableName: pgTable, live: false, migrate: true })))
			yield* sql`DELETE FROM ${sql(pgTable)}`
			return yield* answersOf(plan).pipe(Effect.provide(Postgres.layer(company, { tableName: pgTable, live: false })))
		}).pipe(Effect.provide(PgClient.layer({ url: Redacted.make(pgUrl!) })), Effect.scoped) as Effect.Effect<Answers>
	)

describe("QL03a: the company's queries on every store", () => {
	const expected: Array<Answers> = []

	beforeAll(async () => {
		for (const plan of plans) expected.push(await memory(plan))
	}, 120_000)

	it("memory answers every query, reducers in process", () => {
		const reducerAnswers = expected.flatMap((a) =>
			Object.keys(a.answers).filter((k) => /^(CurrentAssignment|CasesAboutScan|CasesByDepot|CaseResolution)\(/.test(k))
		)
		expect(reducerAnswers.length).toBeGreaterThan(HISTORIES)
		expect(expected.every((a) => !a.sql)).toBe(true)
	})

	it("SQLite answers as memory, reducers in SQL", async () => {
		for (const [i, plan] of plans.entries()) {
			const got = await sqlite(plan)
			expect(got.sql).toBe(true)
			expect(got.answers, `history ${i}`).toEqual(expected[i]!.answers)
		}
	}, 120_000)

	it.skipIf(pgUrl === undefined)(
		`Postgres answers as memory, reducers in SQL${pgUrl === undefined ? " (skipped: GES_PG_URL is not set)" : ""}`,
		async () => {
			for (const [i, plan] of plans.entries()) {
				const got = await postgres(plan)
				expect(got.sql).toBe(true)
				expect(got.answers, `history ${i}`).toEqual(expected[i]!.answers)
			}
		},
		300_000
	)
})
