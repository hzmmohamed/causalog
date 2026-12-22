/**
 * #202 (Q07, first half): materialisation policies and `QueryBoundExceeded`. A query with a `bound` and no policy is
 * refused beyond it: the count is the events the reference fold read (Q07-2). A policy (`Materialize.lazy()`,
 * `warmOnActivity()`, `alwaysWarm()`, Q07-5) lifts the bound, is part of the query's fingerprint, and stands in for a
 * bound in `Model.make`'s `QueryUnbounded` warning. `Materialize` and `QueryBoundExceeded` are on the root (Q07-6).
 * The Postgres half, a warm table answering, is `@causalog/postgres`'s `Materialize.pg.test.ts`.
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer } from "effect"

import * as Causalog from "../index.js"
import * as Deployment from "../Deployment.js"
import { DraftEventChain } from "../DraftEventChain.js"
import { EventStore } from "../EventStore.js"
import { Memory } from "../memory.js"
import * as Model from "../Model.js"
import * as Queries from "../Queries.js"
import { libraryRegistry } from "./libraryFixture.js"

import type { AnyQuery } from "../QueryRegistry.js"

const { Query, Filter } = Model.kit(libraryRegistry)

/** The library's BookAdded counted, with `bound` and no policy. */
const booksCounted = (events: number) =>
	Query.make("BooksCounted", {
		description: "How many books were added.",
		params: {},
		sources: () => Filter.tag("BookAdded"),
		fold: (f) => f.count(),
		bound: { events },
	})

/** Books `from` to `from + n - 1`, one chain each: `n` BookAdded events. */
const addBooks = (from: number, n: number) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		for (let i = from; i < from + n; i++)
			yield* store.append(
				DraftEventChain.create(libraryRegistry).add("book", {
					tag: "BookAdded",
					payload: { title: `Book ${i}`, isbn: `isbn-${i}` },
					backlinks: {},
				})
			)
	})

/** A fresh memory store of the library registry. */
const memory = () => Layer.fresh(Memory.layer(libraryRegistry))

/** The manifest of a model holding `query` alone. */
const manifestOf = (query: AnyQuery) =>
	Deployment.manifest(Model.make("Library", { events: libraryRegistry, commands: [], queries: [query] }), {
		store: { table: "events", ddlHash: "ddl", layout: 1, syncTable: false },
	})

/** The queries `Model.make` warns are unbounded, for a model holding `query` alone. */
const unbounded = (query: AnyQuery) =>
	Model.make("Library", { events: libraryRegistry, commands: [], queries: [query] })
		.warnings.filter((w) => w._tag === "QueryUnbounded")
		.map((w) => w.query)

describe("#202: query bounds and materialisation policies", () => {
	it.effect.fails("#202: a query with a bound and no policy is refused beyond it", () =>
		Effect.gen(function* () {
			for (const bound of [5, 3]) {
				const query = booksCounted(bound)
				yield* Effect.gen(function* () {
					// Events the sources do not match, before the books and between them: the store holds more than
					// `bound` events while the fold reads only the BookAdded ones (Q07-2).
					const store = yield* EventStore
					const member = (name: string) =>
						store.append(
							DraftEventChain.create(libraryRegistry).add("member", { tag: "MemberRegistered", payload: { name }, backlinks: {} })
						)
					yield* member("first")
					yield* member("second")
					for (let i = 0; i < bound; i++) {
						yield* addBooks(i, 1)
						yield* member(`after ${i}`)
					}
					expect((yield* Queries.run(query, {})).value).toBe(bound)
					yield* addBooks(bound, 1)
					const refused = yield* Effect.flip(Queries.run(query, {}))
					// @ts-expect-error #202: not built yet
					expect(refused).toBeInstanceOf(Causalog.QueryBoundExceeded)
					expect(refused).toMatchObject({ _tag: "QueryBoundExceeded", query: "BooksCounted", bound })
				}).pipe(Effect.provide(memory()))
			}
		})
	)

	it.effect.fails("#202: a materialisation policy lifts the bound", () =>
		Effect.gen(function* () {
			// @ts-expect-error #202: not built yet
			const lazy = Query.make("BooksLazy", { description: "How many books were added.", params: {}, sources: () => Filter.tag("BookAdded"), fold: (f) => f.count(), bound: { events: 3 }, materialize: Causalog.Materialize.lazy() })
			// @ts-expect-error #202: not built yet
			const onActivity = Query.make("BooksOnActivity", { description: "How many books were added.", params: {}, sources: () => Filter.tag("BookAdded"), fold: (f) => f.count(), bound: { events: 3 }, materialize: Causalog.Materialize.warmOnActivity() })
			yield* addBooks(0, 4)
			expect((yield* Queries.run(lazy, {})).value).toBe(4)
			yield* addBooks(4, 6)
			expect((yield* Queries.run(lazy, {})).value).toBe(10)
			// The memory store has no warm table: the other engines answer.
			expect((yield* Queries.run(onActivity, {})).value).toBe(10)
		}).pipe(Effect.provide(memory()))
	)

	it.fails("#202: the policy is part of the query's fingerprint", () => {
		const none = Query.make("Books", { description: "How many books were added.", params: {}, sources: () => Filter.tag("BookAdded"), fold: (f) => f.count() })
		// @ts-expect-error #202: not built yet
		const lazy = Query.make("Books", { description: "How many books were added.", params: {}, sources: () => Filter.tag("BookAdded"), fold: (f) => f.count(), materialize: Causalog.Materialize.lazy() })
		// @ts-expect-error #202: not built yet
		const lazyAgain = Query.make("Books", { description: "How many books were added.", params: {}, sources: () => Filter.tag("BookAdded"), fold: (f) => f.count(), materialize: Causalog.Materialize.lazy() })
		// @ts-expect-error #202: not built yet
		const onActivity = Query.make("Books", { description: "How many books were added.", params: {}, sources: () => Filter.tag("BookAdded"), fold: (f) => f.count(), materialize: Causalog.Materialize.warmOnActivity() })
		// @ts-expect-error #202: not built yet
		const onActivityAgain = Query.make("Books", { description: "How many books were added.", params: {}, sources: () => Filter.tag("BookAdded"), fold: (f) => f.count(), materialize: Causalog.Materialize.warmOnActivity() })
		// @ts-expect-error #202: not built yet
		const warm = Query.make("Books", { description: "How many books were added.", params: {}, sources: () => Filter.tag("BookAdded"), fold: (f) => f.count(), materialize: Causalog.Materialize.alwaysWarm() })
		// @ts-expect-error #202: not built yet
		const warmAgain = Query.make("Books", { description: "How many books were added.", params: {}, sources: () => Filter.tag("BookAdded"), fold: (f) => f.count(), materialize: Causalog.Materialize.alwaysWarm() })

		const fingerprints = [none, lazy, onActivity, warm].map((q) => Deployment.queryFingerprint(q as AnyQuery))
		expect(new Set(fingerprints).size).toBe(4)
		expect(Deployment.queryFingerprint(lazyAgain as AnyQuery)).toBe(fingerprints[1])
		expect(Deployment.queryFingerprint(onActivityAgain as AnyQuery)).toBe(fingerprints[2])
		expect(Deployment.queryFingerprint(warmAgain as AnyQuery)).toBe(fingerprints[3])

		for (const [from, to] of [
			[none, warm],
			[lazy, onActivity],
		] as const) {
			const changes = Deployment.diff(manifestOf(from as AnyQuery), manifestOf(to as AnyQuery))
			expect(changes).toHaveLength(1)
			expect(changes[0]).toMatchObject({ _tag: "QueryChanged", query: "Books" })
		}
	})

	it.fails("#202: Model.make does not warn about a query with a policy and no bound", () => {
		// @ts-expect-error #202: not built yet
		const warmOnly = Query.make("WarmBooks", { description: "How many books were added.", params: {}, sources: () => Filter.tag("BookAdded"), fold: (f) => f.count(), materialize: Causalog.Materialize.alwaysWarm() })
		const neither = Query.make("Books", { description: "How many books were added.", params: {}, sources: () => Filter.tag("BookAdded"), fold: (f) => f.count() })
		const boundOnly = Query.make("BoundBooks", { description: "How many books were added.", params: {}, sources: () => Filter.tag("BookAdded"), fold: (f) => f.count(), bound: { events: 100 } })
		expect(unbounded(warmOnly as AnyQuery)).toEqual([])
		expect(unbounded(neither as AnyQuery)).toEqual(["Books"])
		expect(unbounded(boundOnly as AnyQuery)).toEqual([])
	})
})
