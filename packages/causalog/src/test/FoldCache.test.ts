/**
 * Fold-state caches (Q06, `docs/architecture/queries.md` §11): each fold's
 * incremental form against its `run`, the cache keys, the in-memory cache, and
 * `Queries.run` with a cache asked for an earlier frontier. The conformance
 * suite (`@causalog/testing`, `foldCacheContract.ts`) checks cached
 * against uncached runs over generated histories on every store.
 */
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Layer, Option } from "effect"
import * as fc from "fast-check"

import { OpenLoans } from "../../examples/library/commands-lending.js"
import { DraftEventChain } from "../DraftEventChain.js"
import { EventStore } from "../EventStore.js"
import { foldKit, inOrder } from "../Fold.js"
import { FoldCache, keyOf } from "../FoldCache.js"
import { Memory } from "../memory.js"
import * as Model from "../Model.js"
import * as Queries from "../Queries.js"
import { BOOK, libraryRegistry, MARY, seedLibrary } from "./libraryFixture.js"

import type { Fold } from "../Fold.js"
import type { Position } from "../Position.js"
import type { AnyQuery } from "../QueryRegistry.js"

interface Ev {
	readonly occurredAt: DateTime.Utc
	readonly id: string
	readonly n: number
}

const kit = foldKit<Ev>()

const folds: ReadonlyArray<readonly [string, Fold<unknown, Ev>]> = [
	["exists", kit.exists()],
	["count", kit.count()],
	["list", kit.list((e) => `${e.id}:${e.n}`)],
	// Order-dependent on purpose.
	["reduce", kit.reduce<ReadonlyArray<string>>([], (s, e) => [...s, e.id])],
]

/** Events with distinct ids and colliding times, so the id breaks ties. */
const events = fc.uniqueArray(
	fc.record({ at: fc.integer({ min: 0, max: 20 }), id: fc.string({ minLength: 1, maxLength: 3 }), n: fc.integer() }),
	{ selector: (e) => e.id, maxLength: 25 }
)
const toEv = (e: { at: number; id: string; n: number }): Ev => ({ occurredAt: DateTime.makeUnsafe(e.at), id: e.id, n: e.n })

/** `run` over the chunks in `(occurredAt, id)` order, or the advanced state's answer when every chunk advances. */
const advanceAll = (fold: Fold<unknown, Ev>, chunks: ReadonlyArray<ReadonlyArray<Ev>>) => {
	const incremental = fold.incremental!
	let state = incremental.empty()
	for (const chunk of chunks) {
		const next = incremental.advance(state, inOrder(chunk))
		if (Option.isNone(next)) return Option.none()
		state = next.value
	}
	return Option.some(incremental.answer(state))
}

const chunksOf = (all: ReadonlyArray<Ev>, cuts: ReadonlyArray<number>): ReadonlyArray<ReadonlyArray<Ev>> => {
	const points = [...new Set(cuts.map((c) => c % (all.length + 1)))].sort((a, b) => a - b)
	const chunks: Array<ReadonlyArray<Ev>> = []
	let from = 0
	for (const p of [...points, all.length]) {
		chunks.push(all.slice(from, p))
		from = p
	}
	return chunks
}

describe("Fold.incremental (Q06)", () => {
	for (const [name, fold] of folds) {
		// Generated cases can pass vitest's 5 s default on CI's busy runner; 30 s is explicit (#427, #417).
		it(`${name}: advancing over chunks in any arrival order gives run's answer, or refolds`, () => {
			fc.assert(
				fc.property(events, fc.array(fc.nat()), (raw, cuts) => {
					const all = raw.map(toEv)
					const expected = fold.run(inOrder(all))
					const advanced = advanceAll(fold, chunksOf(all, cuts))
					if (Option.isSome(advanced)) expect(advanced.value).toEqual(expected)
					// Only `reduce` may refuse, and only when a later chunk holds an event sorting before an earlier one.
					else expect(name).toBe("reduce")
				})
			)
		}, 30_000)
	}

	it("exists, count and list always advance; reduce advances when every new event sorts after its last", () => {
		fc.assert(
			fc.property(events, fc.array(fc.nat()), (raw, cuts) => {
				const all = raw.map(toEv)
				const chunks = chunksOf(all, cuts)
				for (const [name, fold] of folds) {
					if (name !== "reduce") expect(Option.isSome(advanceAll(fold, chunks))).toBe(true)
				}
				// Chunks of the events already in order: a reduce always advances.
				expect(Option.isSome(advanceAll(folds[3][1], chunksOf(inOrder(all), cuts)))).toBe(true)
			})
		)
	}, 30_000)

	it("reduce refuses a late event with an earlier occurredAt", () => {
		const fold = folds[3][1].incremental!
		const late = { occurredAt: DateTime.makeUnsafe(1), id: "b", n: 0 }
		const first = fold.advance(fold.empty(), [{ occurredAt: DateTime.makeUnsafe(2), id: "a", n: 0 }])
		expect(Option.isNone(fold.advance(Option.getOrThrow(first), [late]))).toBe(true)
		// Same time, lesser id: also before.
		const tie = { occurredAt: DateTime.makeUnsafe(2), id: "0", n: 0 }
		expect(Option.isNone(fold.advance(Option.getOrThrow(first), [tie]))).toBe(true)
	})
})

const { Query, Filter, Id } = Model.kit(libraryRegistry)

const LoanCount = Query.make("LoanCount", {
	description: "How many times a book was loaned.",
	params: { book: Id("BookAdded") },
	sources: ({ book }) => Filter.tag("BookLoaned").tracesTo(book, { via: "book" }),
	fold: (f) => f.count(),
})

/** As `LoanCount`, its sources but for the tag: another fingerprint. */
const ReturnCount = Query.make("LoanCount", {
	description: "How many times a book was loaned.",
	params: { book: Id("BookAdded") },
	sources: ({ book }) => Filter.tag("BookReturned").tracesTo(book, { anyRole: "BookAdded" }),
	fold: (f) => f.count(),
})

/** As `LoanCount`, but for its fold, which the fingerprint does not hash. */
const LoanExists = Query.make("LoanCount", {
	description: "How many times a book was loaned.",
	params: { book: Id("BookAdded") },
	sources: ({ book }) => Filter.tag("BookLoaned").tracesTo(book, { via: "book" }),
	fold: (f) => f.exists(),
})

describe("FoldCache keys (Q06)", () => {
	const book = "bafkreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	const other = "bafkreibbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

	it("one key per query and parameters; a changed fingerprint or fold is a new key", () => {
		const key = (query: AnyQuery, b: string) => Option.getOrThrow(keyOf(query, { book: b }))
		expect(key(LoanCount, book)).toBe(key(LoanCount, book))
		expect(key(LoanCount, book)).not.toBe(key(LoanCount, other))
		expect(key(ReturnCount, book)).not.toBe(key(LoanCount, book))
		expect(key(LoanExists, book)).not.toBe(key(LoanCount, book))
	})

	it("parameters that do not encode are not cached", () => {
		expect(Option.isNone(keyOf(LoanCount, { book: 42 }))).toBe(true)
	})
})

describe("FoldCache.memory (Q06)", () => {
	const entry = (n: number) => ({ state: n, frontier: `p${n}` as Position })

	it.effect("keeps at most `capacity` entries, the least recently used evicted first", () =>
		Effect.gen(function* () {
			const cache = FoldCache.makeMemory({ capacity: 2 })
			yield* cache.set("a", entry(1))
			yield* cache.set("b", entry(2))
			yield* cache.get("a")
			yield* cache.set("c", entry(3))
			expect(Option.isSome(yield* cache.get("a"))).toBe(true)
			expect(Option.isNone(yield* cache.get("b"))).toBe(true)
			expect(Option.isSome(yield* cache.get("c"))).toBe(true)
			yield* cache.clear
			expect(Option.isNone(yield* cache.get("a"))).toBe(true)
		})
	)
})

describe("Queries.run with a FoldCache (Q06)", () => {
	it.effect("an earlier frontier than the entry's is answered from scratch and the entry kept", () =>
		Effect.gen(function* () {
			const store = yield* EventStore
			const cache = FoldCache.makeMemory()
			const withCache = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.provideService(effect, FoldCache, cache)
			const { ids } = yield* store.append(
				DraftEventChain.make(libraryRegistry)
					.add("member", { tag: "MemberRegistered", payload: MARY, backlinks: {} })
					.add("book", { tag: "BookAdded", payload: BOOK, backlinks: {} })
			)
			const before = (yield* store.captureContext({})).at
			yield* store.append(
				DraftEventChain.make(libraryRegistry).add({
					tag: "BookLoaned",
					payload: {},
					backlinks: { book: ids.book, member: ids.member },
				})
			)
			expect((yield* withCache(Queries.run(LoanCount, { book: ids.book }))).value).toBe(1)
			const past = yield* withCache(Queries.run(LoanCount, { book: ids.book }, { upTo: before }))
			expect(past).toEqual({ value: 0, frontier: before })
			// The entry still answers at the head.
			const key = Option.getOrThrow(keyOf(LoanCount, { book: ids.book }))
			const kept = Option.getOrThrow(yield* cache.get(key))
			expect(LoanCount.fold.incremental?.answer(kept.state)).toBe(1)
		}).pipe(Effect.provide(Memory.layer(libraryRegistry)))
	)
})

describe("#499: FoldCache.layerMemory", () => {
	/** The seeded book and a second one, Dune; then OpenLoans run for each, in that order, with `layer`'s cache. */
	const runBoth = (layer: Layer.Layer<FoldCache>) =>
		Effect.gen(function* () {
			const ids = yield* seedLibrary
			const store = yield* EventStore
			const { ids: dune } = yield* store.append(
				DraftEventChain.make(libraryRegistry).add("dune", {
					tag: "BookAdded",
					payload: { title: "Dune", isbn: "978-0441172719" },
					backlinks: {},
				})
			)
			return yield* Effect.gen(function* () {
				yield* Queries.run(OpenLoans, { book: ids.book })
				yield* Queries.run(OpenLoans, { book: dune.dune })
				const cache = yield* Queries.FoldCache
				const held = (book: string) =>
					Effect.map(cache.get(Option.getOrThrow(keyOf(OpenLoans, { book }))), Option.isSome)
				return { seeded: yield* held(ids.book), dune: yield* held(dune.dune) }
			}).pipe(Effect.provide(Layer.fresh(layer)))
		}).pipe(Effect.provide(Memory.layer(libraryRegistry)))

	it.effect.fails("#499: the memory fold cache is a layer named layerMemory", () =>
		Effect.gen(function* () {
			// @ts-expect-error #499: not built yet
			expect(yield* runBoth(Queries.FoldCache.layerMemory({ capacity: 1 }))).toEqual({ seeded: false, dune: true })
			// @ts-expect-error #499: not built yet
			expect(yield* runBoth(Queries.FoldCache.layerMemory())).toEqual({ seeded: true, dune: true })
			expect((Queries.FoldCache as unknown as { readonly memory?: unknown }).memory).toBeUndefined()
			expect(typeof Queries.FoldCache.makeMemory).toBe("function")
		})
	)
})
