/**
 * #202 (Q07, first half): materialisation policies and `QueryBoundExceeded`. A query with a `bound` and no policy is
 * refused beyond it: the count is the events the reference fold read (Q07-2). A policy (`Materialize.lazy()`,
 * `warmOnActivity()`, `alwaysWarm()`, Q07-5) lifts the bound, is part of the query's fingerprint, and stands in for a
 * bound in `Model.make`'s `QueryUnbounded` warning. `Materialize` and `QueryBoundExceeded` are on the root (Q07-6).
 * The Postgres half, a warm table answering, is `@causalog/postgres`'s `Materialize.pg.test.ts`.
 */
import { describe, expect, it } from "@effect/vitest"
import { Duration, Effect, Layer, Stream } from "effect"

import * as Causalog from "../index.js"
import * as Deployment from "../Deployment.js"
import { DraftEventChain } from "../DraftEventChain.js"
import { EventStore } from "../EventStore.js"
import { FoldCache } from "../FoldCache.js"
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
				DraftEventChain.make(libraryRegistry).add("book", {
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
	it.effect("#202: a query with a bound and no policy is refused beyond it", () =>
		Effect.gen(function* () {
			for (const bound of [5, 3]) {
				const query = booksCounted(bound)
				yield* Effect.gen(function* () {
					// Events the sources do not match, before the books and between them: the store holds more than
					// `bound` events while the fold reads only the BookAdded ones (Q07-2).
					const store = yield* EventStore
					const member = (name: string) =>
						store.append(
							DraftEventChain.make(libraryRegistry).add("member", { tag: "MemberRegistered", payload: { name }, backlinks: {} })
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
					expect(refused).toBeInstanceOf(Causalog.QueryBoundExceeded)
					expect(refused).toMatchObject({ _tag: "QueryBoundExceeded", query: "BooksCounted", bound })
				}).pipe(Effect.provide(memory()))
			}
		})
	)

	it.effect("#202: a materialisation policy lifts the bound", () =>
		Effect.gen(function* () {
			const lazy = Query.make("BooksLazy", { description: "How many books were added.", params: {}, sources: () => Filter.tag("BookAdded"), fold: (f) => f.count(), bound: { events: 3 }, materialize: Causalog.Materialize.lazy() })
			const onActivity = Query.make("BooksOnActivity", { description: "How many books were added.", params: {}, sources: () => Filter.tag("BookAdded"), fold: (f) => f.count(), bound: { events: 3 }, materialize: Causalog.Materialize.warmOnActivity() })
			yield* addBooks(0, 4)
			expect((yield* Queries.run(lazy, {})).value).toBe(4)
			yield* addBooks(4, 6)
			expect((yield* Queries.run(lazy, {})).value).toBe(10)
			// The memory store has no warm table: the other engines answer.
			expect((yield* Queries.run(onActivity, {})).value).toBe(10)
		}).pipe(Effect.provide(memory()))
	)

	it("#202: the policy is part of the query's fingerprint", () => {
		const none = Query.make("Books", { description: "How many books were added.", params: {}, sources: () => Filter.tag("BookAdded"), fold: (f) => f.count() })
		const lazy = Query.make("Books", { description: "How many books were added.", params: {}, sources: () => Filter.tag("BookAdded"), fold: (f) => f.count(), materialize: Causalog.Materialize.lazy() })
		const lazyAgain = Query.make("Books", { description: "How many books were added.", params: {}, sources: () => Filter.tag("BookAdded"), fold: (f) => f.count(), materialize: Causalog.Materialize.lazy() })
		const onActivity = Query.make("Books", { description: "How many books were added.", params: {}, sources: () => Filter.tag("BookAdded"), fold: (f) => f.count(), materialize: Causalog.Materialize.warmOnActivity() })
		const onActivityAgain = Query.make("Books", { description: "How many books were added.", params: {}, sources: () => Filter.tag("BookAdded"), fold: (f) => f.count(), materialize: Causalog.Materialize.warmOnActivity() })
		const warm = Query.make("Books", { description: "How many books were added.", params: {}, sources: () => Filter.tag("BookAdded"), fold: (f) => f.count(), materialize: Causalog.Materialize.alwaysWarm() })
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

	it("#202: Model.make does not warn about a query with a policy and no bound", () => {
		const warmOnly = Query.make("WarmBooks", { description: "How many books were added.", params: {}, sources: () => Filter.tag("BookAdded"), fold: (f) => f.count(), materialize: Causalog.Materialize.alwaysWarm() })
		const neither = Query.make("Books", { description: "How many books were added.", params: {}, sources: () => Filter.tag("BookAdded"), fold: (f) => f.count() })
		const boundOnly = Query.make("BoundBooks", { description: "How many books were added.", params: {}, sources: () => Filter.tag("BookAdded"), fold: (f) => f.count(), bound: { events: 100 } })
		expect(unbounded(warmOnly as AnyQuery)).toEqual([])
		expect(unbounded(neither as AnyQuery)).toEqual(["Books"])
		expect(unbounded(boundOnly as AnyQuery)).toEqual([])
	})
})

/** The library's BookAdded counted, with `materialize`. */
const booksWith = (materialize: Causalog.Materialize.Policy) =>
	Query.make("Books", { description: "How many books were added.", params: {}, sources: () => Filter.tag("BookAdded"), fold: (f) => f.count(), materialize })

describe("#204: the freshness requirement and the fingerprint", () => {
	it("#204: the freshness requirement is part of the query's fingerprint", () => {
		const fingerprint = (materialize: Causalog.Materialize.Policy) => Deployment.queryFingerprint(booksWith(materialize) as AnyQuery)
		const plain = fingerprint(Causalog.Materialize.alwaysWarm())
		const twoSeconds = fingerprint(Causalog.Materialize.alwaysWarm({ freshness: "2 seconds" }))
		const fiveSeconds = fingerprint(Causalog.Materialize.alwaysWarm({ freshness: "5 seconds" }))
		expect(new Set([plain, twoSeconds, fiveSeconds]).size).toBe(3)
		const onActivity = fingerprint(Causalog.Materialize.warmOnActivity({ freshness: "2 seconds" }))
		const onActivityAgain = fingerprint(Causalog.Materialize.warmOnActivity({ freshness: "2 seconds" }))
		expect(onActivityAgain).toBe(onActivity)
	})

	it("#204: a policy given no freshness keeps its fingerprint", () => {
		// Recorded on the base, before the option existed: a deployed manifest that does not use it is unchanged.
		expect(Deployment.queryFingerprint(booksWith(Causalog.Materialize.alwaysWarm()) as AnyQuery)).toBe("bciqoun7sl767askipmhcrlsy5f2hhdgivpt4sragocbiirmmpi3eiby")
		expect(Deployment.queryFingerprint(booksWith(Causalog.Materialize.warmOnActivity()) as AnyQuery)).toBe("bciqawzlef465ofzseiph7oofp6rfezyetqi3vtycpcib56qf55gtgti")
	})
})

describe("freshness requirements beyond #204's criteria", () => {
	it("a warm policy's requirement is the one given, else 5 seconds", () => {
		const { alwaysWarm, warmOnActivity, freshnessOf, DEFAULT_FRESHNESS } = Causalog.Materialize
		expect(Duration.toMillis(DEFAULT_FRESHNESS)).toBe(5_000)
		expect(Duration.toMillis(freshnessOf(alwaysWarm()))).toBe(5_000)
		expect(Duration.toMillis(freshnessOf(warmOnActivity({ idle: "1 minute" })))).toBe(5_000)
		expect(Duration.toMillis(freshnessOf(alwaysWarm({ freshness: "2 seconds" })))).toBe(2_000)
		expect(Duration.toMillis(freshnessOf(warmOnActivity({ freshness: 750 })))).toBe(750)
		// Given no requirement, the policy is what it was before the option existed.
		expect(alwaysWarm()).toStrictEqual({ _tag: "AlwaysWarm" })
		expect(Object.keys(warmOnActivity())).toStrictEqual(["_tag", "idle"])
	})

	it("the requirement, not the idle time, changes a warmOnActivity query's fingerprint", () => {
		const fingerprint = (materialize: Causalog.Materialize.Policy) => Deployment.queryFingerprint(booksWith(materialize) as AnyQuery)
		const { warmOnActivity, alwaysWarm } = Causalog.Materialize
		expect(fingerprint(warmOnActivity({ idle: "1 minute", freshness: "2 seconds" }))).toBe(
			fingerprint(warmOnActivity({ idle: "1 hour", freshness: "2 seconds" }))
		)
		expect(fingerprint(warmOnActivity({ freshness: "2 seconds" }))).not.toBe(fingerprint(warmOnActivity()))
		// The same requirement on another kind of policy is still another policy.
		expect(fingerprint(warmOnActivity({ freshness: "2 seconds" }))).not.toBe(fingerprint(alwaysWarm({ freshness: "2 seconds" })))
		// The same duration written two ways is one requirement.
		expect(fingerprint(alwaysWarm({ freshness: "2 seconds" }))).toBe(fingerprint(alwaysWarm({ freshness: 2_000 })))
	})
})

/** `run`'s refusal as a value: the error's tag, query and bound, or the answer's value. */
const outcome = <A, R>(self: Effect.Effect<{ readonly value: A }, unknown, R>) =>
	Effect.match(self, {
		onFailure: (e) => ({ refused: e instanceof Causalog.QueryBoundExceeded ? { query: e.query, bound: e.bound } : e }),
		onSuccess: (answer) => ({ value: answer.value }),
	})

describe("#202: the bound on every in-process read (round 1)", () => {
	it.effect("refuses { explain: true } beyond the bound, as the reference engine reads", () =>
		Effect.gen(function* () {
			const query = booksCounted(2)
			yield* addBooks(0, 2)
			expect(yield* outcome(Queries.run(query, {}, { explain: true }))).toEqual({ value: 2 })
			yield* addBooks(2, 1)
			expect(yield* outcome(Queries.run(query, {}, { explain: true }))).toEqual({ refused: { query: "BooksCounted", bound: 2 } })
		}).pipe(Effect.provide(memory()))
	)

	it.effect("does not refuse watch beyond the bound", () =>
		Effect.gen(function* () {
			const query = booksCounted(2)
			yield* addBooks(0, 3)
			const [first] = yield* Queries.watch(query, {}).pipe(Stream.take(1), Stream.runCollect)
			expect(first!.value).toBe(3)
		}).pipe(Effect.provide(memory()))
	)

	it.effect("with a fold cache, refuses a read from scratch beyond the bound; an advance of a stored entry is not refused", () =>
		Effect.gen(function* () {
			// A miss over 4 events reads them all: refused, and nothing is stored.
			const query = booksCounted(3)
			yield* addBooks(0, 4)
			expect(yield* outcome(Queries.run(query, {}))).toEqual({ refused: { query: "BooksCounted", bound: 3 } })
			expect(yield* outcome(Queries.run(query, {}))).toEqual({ refused: { query: "BooksCounted", bound: 3 } })
		}).pipe(Effect.provide(Layer.merge(memory(), Layer.fresh(Queries.FoldCache.layerMemory()))))
	)

	it.effect("with a fold cache, answers within the bound, then advances its entry past it (Q07-2: a cached advance is exempt)", () =>
		Effect.gen(function* () {
			const query = booksCounted(3)
			yield* addBooks(0, 3)
			expect(yield* outcome(Queries.run(query, {}))).toEqual({ value: 3 })
			yield* addBooks(3, 1)
			expect(yield* outcome(Queries.run(query, {}))).toEqual({ value: 4 })
			// Cleared, the next read is a miss again: it reads from scratch, and is counted.
			const cache = yield* FoldCache
			yield* cache.clear
			expect(yield* outcome(Queries.run(query, {}))).toEqual({ refused: { query: "BooksCounted", bound: 3 } })
		}).pipe(Effect.provide(Layer.merge(memory(), Layer.fresh(Queries.FoldCache.layerMemory()))))
	)

	it("refuses a bound that is not a whole number of events where the query is made", () => {
		const make = (events: number) => () =>
			Query.make("Odd", { description: "d", params: {}, sources: () => Filter.tag("BookAdded"), fold: (f) => f.count(), bound: { events } })
		expect(make(2.5)).toThrow(/bound\.events must be a whole number/)
		expect(make(-1)).toThrow(/bound\.events must be a whole number/)
		expect(make(Number.NaN)).toThrow(/bound\.events must be a whole number/)
		expect(make(0)).not.toThrow()
	})
})
