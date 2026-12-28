/**
 * #202 (Q07-2, round 1): on SQLite, a reducer query with a `bound` and no materialisation policy is answered by
 * SQL (`ReducerSql`) and refused beyond the bound as the reference engine would: the events its sources select up
 * to the frontier, counted in SQL at that frontier. Events the sources do not select are interleaved, so the store
 * holds more than the bound while the count does not.
 */
import { describe, expect, it } from "@effect/vitest"
import { SqliteClient } from "@effect/sql-sqlite-node"
import { Effect, Layer, Option } from "effect"

import { Sqlite } from "../index.js"
import { DraftEventChain } from "../../../causalog/src/DraftEventChain.js"
import { EventStore } from "../../../causalog/src/EventStore.js"
import * as Model from "../../../causalog/src/Model.js"
import * as Queries from "../../../causalog/src/Queries.js"
import { QueryBoundExceeded } from "../../../causalog/src/Query.js"
import { ReducerSql } from "../../../causalog/src/ReducerSql.js"
import { libraryRegistry } from "../../../causalog/src/test/libraryFixture.js"

const { Query, Filter } = Model.kit(libraryRegistry)

/** Reducer-kit queries over BookAdded with `bound` and no policy: the SQL engine answers each. */
const boundedReducerQueries = (events: number) => [
	Query.make("BooksCountedSql", {
		description: "How many books were added.",
		params: {},
		sources: () => Filter.tag("BookAdded"),
		fold: (f) => f.count(),
		bound: { events },
	}),
	Query.make("LatestTitleSql", {
		description: "The title of the book added last.",
		params: {},
		sources: () => Filter.tag("BookAdded"),
		fold: (f) => f.latest("BookAdded", "payload.title"),
		bound: { events },
	}),
]

/** A `ReducerSql` over the store's, counting the statements it answers. */
const countingSql = (calls: { n: number }) =>
	Layer.effect(
		ReducerSql,
		Effect.map(ReducerSql, (inner) => ({
			answer: (...args: Parameters<typeof inner.answer>) => {
				calls.n++
				return inner.answer(...args)
			},
		}))
	)

/**
 * Appends `bound` books with a MemberRegistered before them and after each (events the sources do not select),
 * runs each query (expected: answered by SQL), then adds one more book and runs each again (expected: refused).
 */
const atAndPastBound = (bound: number) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		const add = (draft: ReturnType<typeof DraftEventChain.make<typeof libraryRegistry>>) => store.append(draft)
		const member = (name: string) =>
			add(DraftEventChain.make(libraryRegistry).add("member", { tag: "MemberRegistered", payload: { name }, backlinks: {} }))
		const book = (i: number) =>
			add(
				DraftEventChain.make(libraryRegistry).add("book", {
					tag: "BookAdded",
					payload: { title: `Book ${i}`, isbn: `isbn-${i}` },
					backlinks: {},
				})
			)
		yield* member("first")
		for (let i = 0; i < bound; i++) {
			yield* book(i)
			yield* member(`after ${i}`)
		}
		const calls = { n: 0 }
		// The SQL store's layer provides `ReducerSql`, though its type does not name it.
		const sqlOfStore = countingSql(calls) as unknown as Layer.Layer<ReducerSql>
		const run = (query: ReturnType<typeof boundedReducerQueries>[number]) =>
			Queries.run(query as never, {} as never).pipe(
				Effect.provide(sqlOfStore),
				Effect.match({
					onFailure: (e) => ({ refused: e instanceof QueryBoundExceeded ? { query: e.query, bound: e.bound } : e }),
					onSuccess: (answer) => ({ value: answer.value }),
				})
			)
		const queries = boundedReducerQueries(bound)
		const atBound = []
		for (const query of queries) atBound.push(yield* run(query))
		const sqlCalls = calls.n
		yield* book(bound)
		const pastBound = []
		for (const query of queries) pastBound.push(yield* run(query))
		return { queries, atBound, sqlCalls, pastBound }
	})

/** What each run must give: the answers at the bound, from SQL, and the refusals one event past it. */
const expectBounded = (result: Effect.Success<ReturnType<typeof atAndPastBound>>, bound: number) => {
	expect(result.atBound[0]).toEqual({ value: bound })
	// Which book is latest is a tie on occurredAt; that one is answered is what matters here.
	const latest = (result.atBound[1] as { readonly value: Option.Option<string> }).value
	expect(Option.isSome(latest) && latest.value.startsWith("Book ")).toBe(true)
	// Each query answered by SQL: its count statement, then its reducer statement.
	expect(result.sqlCalls).toBe(2 * result.queries.length)
	result.queries.forEach((query, i) =>
		expect(result.pastBound[i], query.name).toEqual({ refused: { query: query.name, bound } })
	)
}

describe("#202: the bound on SQL answers (SQLite)", () => {
	it.effect("a reducer query with a bound and no policy answers at the bound and is refused one event past it", () =>
		Effect.gen(function* () {
			for (const bound of [3, 1]) {
				const result = yield* atAndPastBound(bound).pipe(
					Effect.provide(
						Sqlite.layer(libraryRegistry).pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })), Layer.fresh)
					)
				)
				expectBounded(result, bound)
			}
		})
	)

	it.effect("the count runs at the frontier asked for, not the head", () =>
		Effect.gen(function* () {
			const store = yield* EventStore
			const book = (i: number) =>
				store.append(
					DraftEventChain.make(libraryRegistry).add("book", {
						tag: "BookAdded",
						payload: { title: `Book ${i}`, isbn: `isbn-${i}` },
						backlinks: {},
					})
				)
			const bound = 2
			for (let i = 0; i < bound; i++) yield* book(i)
			const mid = (yield* store.captureContext({})).at
			for (let i = bound; i < bound + 3; i++) yield* book(i)
			const calls = { n: 0 }
			const sqlOfStore = countingSql(calls) as unknown as Layer.Layer<ReducerSql>
			const [counted] = boundedReducerQueries(bound)
			const run = (options?: { readonly upTo: { readonly position: typeof mid } }) =>
				Queries.run(counted as never, {} as never, options as never).pipe(
					Effect.provide(sqlOfStore),
					Effect.match({
						onFailure: (e) => ({ refused: e instanceof QueryBoundExceeded ? e.bound : e }),
						onSuccess: (answer) => ({ value: answer.value }),
					})
				)
			// At the mid frontier the sources select `bound` events, though the head holds more.
			expect(yield* run({ upTo: { position: mid } })).toEqual({ value: bound })
			expect(calls.n).toBe(2)
			expect(yield* run()).toEqual({ refused: bound })
		}).pipe(
			Effect.provide(
				Sqlite.layer(libraryRegistry).pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })), Layer.fresh)
			)
		)
	)
})
