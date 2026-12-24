/**
 * Fold-state caches (`docs/architecture/queries.md` §11): `Queries.run`
 * with a `FoldCache` in context answers exactly as without one.
 *
 * Histories are generated and appended one event at a time in a sampled
 * arrival order (each parent first, `occurredAt` free to go backwards), and
 * after each chunk of appends every query is run with and without the cache:
 * so the cache advances over late events with an earlier `occurredAt`, which a
 * `reduce` cannot take (it refolds) and `list` merges into its sorted state.
 * Read-your-writes (`{ after: token }`) and `upTo` an earlier frontier hold
 * through the cache too.
 */
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Metric, Option } from "effect"
import * as fc from "fast-check"

import { EventStore, Queries } from "causalog"
import { DraftEventChain } from "causalog/store"
import { queryKit } from "causalog/internal"
import type { EventIdBrand } from "causalog"
import type { Position, SealedEventRegistry } from "causalog/store"
import { decodePosition, encodePosition } from "../internal/coreSource.js"
import * as History from "../laws/History.js"
import * as Orders from "../laws/Orders.js"
import { BOOK, libraryRegistry, MARY } from "../libraryRegistry.js"

import type { ConformanceStore } from "./store.js"

const { Query, Filter, Id } = queryKit(libraryRegistry)

type LoanId = EventIdBrand<"BookLoaned">

/** `reduce`, order-independent: a book's open loans as a sorted set. */
const OpenLoans = Query.make("FoldCacheOpenLoans", {
	description: "A book's loans that have not been returned.",
	params: { book: Id("BookAdded") },
	sources: ({ book }) => Filter.tag(["BookLoaned", "BookReturned"]).tracesTo(book, { anyRole: "BookAdded" }),
	fold: (f) =>
		f.reduce<ReadonlyArray<LoanId>>([], (open, event) =>
			event.tag === "BookLoaned"
				? [...open, event.id].sort()
				: open.filter((loan) => loan !== event.backlinks.loan)
		),
})

/** `reduce`, order-dependent on purpose: the log of a book's loans and returns, in fold order. */
const LoanLog = Query.make("FoldCacheLoanLog", {
	description: "A book's loans and returns, in (occurredAt, id) order.",
	params: { book: Id("BookAdded") },
	sources: ({ book }) => Filter.tag(["BookLoaned", "BookReturned"]).tracesTo(book, { anyRole: "BookAdded" }),
	fold: (f) => f.reduce<ReadonlyArray<string>>([], (log, event) => [...log, `${event.tag}:${event.id}`]),
})

/** `reduce` over every loan and return in the store, no parameters: order-dependent. */
const AllLog = Query.make("FoldCacheAllLog", {
	description: "Every loan and return, in (occurredAt, id) order.",
	params: {},
	sources: () => Filter.tag(["BookLoaned", "BookReturned"]),
	fold: (f) => f.reduce<ReadonlyArray<string>>([], (log, event) => [...log, event.id]),
})

const LoanCount = Query.make("FoldCacheLoanCount", {
	description: "How many times a book was loaned.",
	params: { book: Id("BookAdded") },
	sources: ({ book }) => Filter.tag("BookLoaned").tracesTo(book, { via: "book" }),
	fold: (f) => f.count(),
})

const EverReturned = Query.make("FoldCacheEverReturned", {
	description: "Whether any of a book's loans was returned.",
	params: { book: Id("BookAdded") },
	sources: ({ book }) => Filter.tag("BookReturned").tracesTo(book, { anyRole: "BookAdded" }),
	fold: (f) => f.exists(),
})

const LoanTimes = Query.make("FoldCacheLoanTimes", {
	description: "When a book was loaned, with the loan, in order.",
	params: { book: Id("BookAdded") },
	sources: ({ book }) => Filter.tag("BookLoaned").tracesTo(book, { via: "book" }),
	fold: (f) => f.list((event) => `${DateTime.toEpochMillis(event.occurredAt)}:${event.id}`),
})

const perBook = [OpenLoans, LoanLog, LoanCount, EverReturned, LoanTimes] as const

/** How many cached runs had `outcome` so far (`Queries.FoldCacheOutcome`). */
const outcomes = (outcome: Queries.FoldCacheOutcome) =>
	Effect.map(
		Metric.value(
			Metric.withAttributes(
				Metric.counter("causalog_fold_cache_total", {
					description: "Cached query runs by outcome (miss, advanced, refold, dropped, behind)",
				}),
				{ outcome }
			)
		),
		(state) => Number(state.count)
	)

/** Appends one drafted plan event on its own, its parents named by the ids already stored. */
const appendOne = (draft: History.DraftedEvent, ids: ReadonlyArray<string>) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		const empty = DraftEventChain.create(libraryRegistry as SealedEventRegistry)
		const add = empty.add as unknown as (name: string, event: object) => DraftEventChain<SealedEventRegistry>
		const chain = add.call(empty, "e", {
			tag: draft.tag,
			payload: draft.payload,
			backlinks: Object.fromEntries(Object.entries(draft.parents).map(([key, parent]) => [key, ids[parent]])),
			occurredAt: draft.occurredAt,
		})
		const result = yield* store.append(chain as never)
		return { id: (result.ids as Readonly<Record<string, string>>).e, position: result.position }
	})

/** Cuts `order` into chunks at points drawn by `seed`: the appends between two cached runs. */
const chunked = (order: ReadonlyArray<number>, seed: number): ReadonlyArray<ReadonlyArray<number>> => {
	const chunks: Array<Array<number>> = []
	let current: Array<number> = []
	let s = seed >>> 0 || 1
	for (const i of order) {
		current.push(i)
		s = (s * 1103515245 + 12345) >>> 0
		if (s % 3 === 0) {
			chunks.push(current)
			current = []
		}
	}
	if (current.length > 0) chunks.push(current)
	return chunks
}

/** A cache whose entries read back with a frontier from another store instance (a restore from backup). */
const foreignFrontiers = (inner: FoldCacheShape): FoldCacheShape => ({
	...inner,
	get: (key) =>
		Effect.map(inner.get(key), (entry) =>
			Option.map(entry, (e) => {
				const envelope = decodePosition(e.frontier)
				if (Option.isNone(envelope)) return e
				return {
					...e,
					frontier: encodePosition({ ...envelope.value, instance: "a-restored-instance" }) as Position,
				}
			})
		),
})

const { FoldCache } = Queries
type FoldCacheShape = Queries.FoldCacheShape

const T0 = 1_700_000_000_000
const at = (ms: number) => DateTime.makeUnsafe(ms)

export const describeFoldCacheContract = (subject: ConformanceStore) => {
	describe(`${subject.name}: fold-state caches (Q06)`, () => {
		it.effect(
			"over generated histories appended in chunks, late events included, a cached run answers as an uncached one",
			() =>
				Effect.gen(function* () {
					const plans = fc.sample(
						History.accepted(libraryRegistry, { maxEvents: 12, maxRootsPerTag: 2 }).arbitrary,
						{ numRuns: 12, seed: 6 }
					)
					let lateRuns = 0
					let compared = 0
					const refoldsBefore = yield* outcomes("refold")
					const advancedBefore = yield* outcomes("advanced")
					for (const [h, plan] of plans.entries()) {
						const drafts = History.draftsOf(libraryRegistry, plan)
						const order = Orders.sample(plan, 1, h + 1)[0] ?? plan.events.map((_, i) => i)
						const outcome = yield* Effect.gen(function* () {
							const cache = FoldCache.makeMemory()
							const ids: Array<string> = []
							let lastToken: Position | undefined
							let earlier: Position | undefined
							let latestAt = -Infinity
							let late = 0
							for (const chunk of chunked(order, h * 7919 + 1)) {
								for (const i of chunk) {
									const appended = yield* appendOne(drafts[i], ids)
									ids[i] = appended.id
									lastToken = appended.position
									const ms = DateTime.toEpochMillis(drafts[i].occurredAt)
									if (ms < latestAt) late++
									latestAt = Math.max(latestAt, ms)
								}
								const books = plan.events.flatMap((e, i) =>
									e.tag === "BookAdded" && ids[i] !== undefined ? [ids[i] as EventIdBrand<"BookAdded">] : []
								)
								const compare = <Q extends Parameters<typeof Queries.run>[0]>(
									query: Q,
									params: Parameters<typeof Queries.run<Q>>[1],
									options?: Queries.RunOptions
								) =>
									Effect.gen(function* () {
										const plain = yield* Queries.run(query, params, options as never)
										const viaCache = yield* Queries.run(query, params, options as never).pipe(
											Effect.provideService(FoldCache, cache)
										)
										expect(viaCache, `${query.name}, history ${h}`).toEqual(plain)
										compared++
									})
								for (const book of books) for (const query of perBook) yield* compare(query, { book })
								yield* compare(AllLog, {})
								if (lastToken !== undefined) yield* compare(AllLog, {}, { after: { position: lastToken } })
								// An earlier frontier than the cache's: answered from scratch, the entry kept.
								if (earlier !== undefined) yield* compare(AllLog, {}, { upTo: earlier })
								earlier = (yield* Effect.flatMap(EventStore, (store) => store.captureContext({}))).at
							}
							return late
						}).pipe(Effect.provide(subject.layer(libraryRegistry)))
						lateRuns += outcome
					}
					// The histories did deliver events with an earlier `occurredAt` than one already appended.
					expect(lateRuns).toBeGreaterThan(0)
					// …and the cache advanced over some, and refolded a reduce for some.
					expect(compared).toBeGreaterThan(100)
					expect((yield* outcomes("advanced")) - advancedBefore).toBeGreaterThan(0)
					expect((yield* outcomes("refold")) - refoldsBefore).toBeGreaterThan(0)
				}),
			// Twelve generated histories per store; past vitest's 5 s default on CI's Worker-on-Postgres run (#417).
			30_000
		)

		it.effect("a reduce meeting a late event refolds from scratch; count advances over it", () =>
			Effect.gen(function* () {
				const store = yield* EventStore
				const cache = FoldCache.makeMemory()
				const { ids } = yield* store.append(
					DraftEventChain.create(libraryRegistry)
						.add("member", { tag: "MemberRegistered", payload: MARY, backlinks: {}, occurredAt: at(T0) })
						.add("other", {
							tag: "MemberRegistered",
							payload: { name: "Jane" },
							backlinks: {},
							occurredAt: at(T0),
						})
						.add("book", { tag: "BookAdded", payload: BOOK, backlinks: {}, occurredAt: at(T0) })
				)
				const loan = (member: EventIdBrand<"MemberRegistered">, ms: number) =>
					Effect.map(
						store.append(
							DraftEventChain.create(libraryRegistry).add("loan", {
								tag: "BookLoaned",
								payload: {},
								backlinks: { book: ids.book, member },
								occurredAt: at(ms),
							})
						),
						(r) => r.ids.loan
					)
				const withCache = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
					Effect.provideService(effect, FoldCache, cache)

				const later = yield* loan(ids.member, T0 + 2_000)
				const missesBefore = yield* outcomes("miss")
				expect((yield* withCache(Queries.run(LoanLog, { book: ids.book }))).value).toEqual([
					`BookLoaned:${later}`,
				])
				expect(yield* outcomes("miss")).toBe(missesBefore + 1)
				yield* withCache(Queries.run(LoanCount, { book: ids.book }))

				// Late: an earlier `occurredAt` than the cached state's last event.
				const earlier = yield* loan(ids.other, T0 + 1_000)
				const refoldsBefore = yield* outcomes("refold")
				const advancedBefore = yield* outcomes("advanced")
				const answer = yield* withCache(Queries.run(LoanLog, { book: ids.book }))
				expect(answer.value).toEqual([`BookLoaned:${earlier}`, `BookLoaned:${later}`])
				expect(answer).toEqual(yield* Queries.run(LoanLog, { book: ids.book }))
				expect(yield* outcomes("refold")).toBe(refoldsBefore + 1)

				expect((yield* withCache(Queries.run(LoanCount, { book: ids.book }))).value).toBe(2)
				expect(yield* outcomes("advanced")).toBe(advancedBefore + 1)
			}).pipe(Effect.provide(subject.layer(libraryRegistry)))
		)

		it.effect("an entry whose frontier is from another store instance is dropped, and the answer is the store's", () =>
			Effect.gen(function* () {
				const store = yield* EventStore
				const cache = foreignFrontiers(FoldCache.makeMemory())
				const { ids } = yield* store.append(
					DraftEventChain.create(libraryRegistry)
						.add("member", { tag: "MemberRegistered", payload: MARY, backlinks: {} })
						.add("book", { tag: "BookAdded", payload: BOOK, backlinks: {} })
						.add("loan", (ctx) => ({
							tag: "BookLoaned",
							payload: {},
							backlinks: { book: ctx.refs.book, member: ctx.refs.member },
						}))
				)
				const run = Queries.run(LoanCount, { book: ids.book }).pipe(Effect.provideService(FoldCache, cache))
				expect((yield* run).value).toBe(1)
				const droppedBefore = yield* outcomes("dropped")
				expect((yield* run).value).toBe(1)
				expect(yield* outcomes("dropped")).toBe(droppedBefore + 1)
			}).pipe(Effect.provide(subject.layer(libraryRegistry)))
		)

		it.effect("read-your-writes through the cache: a token past the head still fails with PositionAhead", () =>
			Effect.gen(function* () {
				const store = yield* EventStore
				const cache = FoldCache.makeMemory()
				const { ids, position } = yield* store.append(
					DraftEventChain.create(libraryRegistry)
						.add("member", { tag: "MemberRegistered", payload: MARY, backlinks: {} })
						.add("book", { tag: "BookAdded", payload: BOOK, backlinks: {} })
				)
				const run = (after: Position) =>
					Queries.run(LoanCount, { book: ids.book }, { after: { position: after } }).pipe(
						Effect.provideService(FoldCache, cache)
					)
				expect((yield* run(position)).value).toBe(0)
				const loaned = yield* store.append(
					DraftEventChain.create(libraryRegistry).add({
						tag: "BookLoaned",
						payload: {},
						backlinks: { book: ids.book, member: ids.member },
					})
				)
				expect((yield* run(loaned.position)).value).toBe(1)
				const envelope = decodePosition(loaned.position)
				if (Option.isNone(envelope)) return expect.fail("the position does not decode")
				const forged = encodePosition({ ...envelope.value, seq: envelope.value.seq + 1_000 }) as Position
				expect(yield* Effect.flip(run(forged))).toMatchObject({ _tag: "PositionAhead" })
			}).pipe(Effect.provide(subject.layer(libraryRegistry)))
		)
	})
}
