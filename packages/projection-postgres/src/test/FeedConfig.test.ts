/**
 * #199 (T39-3): `Feed.layerConfig`, the feed's optional reader of its options from Effect `Config`, under `feed`
 * with the option names as keys. Observed as Feed.test.ts observes a feed over the memory store: the window it
 * keeps, and where a take is served from. No environment variable is read: a planted `FEED_WINDOW_EVENTS` changes
 * nothing. Then `Feed.config` key by key, and the range read the feed fills from on a store without
 * `readRange` (`ReadRange.readRangeOf`'s fallback over `query`).
 */
import { sequenceOf } from "../../../causalog/src/Position.js"
import { describe, expect, it } from "@effect/vitest"
import {
	ConfigProvider,
	Context,
	DateTime,
	Duration,
	Effect,
	Layer,
	Result,
	Schema as S,
	Stream,
	SubscriptionRef,
} from "effect"
import * as Arr from "effect/Array"

import { DraftEventChain } from "../../../causalog/src/DraftEventChain.js"
import * as Registry from "../../../causalog/src/Registry.js"
import { EventStore, EventStoreReader, UndecodableEvent } from "../../../causalog/src/EventStore.js"
import type { EventStoreReaderShape } from "../../../causalog/src/EventStore.js"
import { Memory } from "../../../causalog/src/memory.js"
import { Sequenced } from "../../../causalog/src/StoreCapabilities.js"
import type { RangeReadOptions } from "../../../causalog/src/StoreCapabilities.js"
import type { StorageFailure } from "../../../causalog/src/StoreErrors.js"
import * as Feed from "../Feed.js"
import { readRangeOf } from "../../../projection/src/ReadRange.js"

const registry = Registry.define({
	T: {
		A: { payload: { n: S.Number }, oneFactPer: ["n"] },
		B: { payload: { n: S.Number }, oneFactPer: ["n"] },
	},
})

const base = DateTime.makeUnsafe("2026-10-15T00:00:00Z")

const appendMany = (from: number, count: number) =>
	Effect.flatMap(EventStore, (store) =>
		store.append(
			DraftEventChain.concat(
				Arr.map(Arr.range(from, from + count - 1), (i) =>
					DraftEventChain.create(registry).add({
						tag: i % 2 === 0 ? "A" : "B",
						payload: { n: i },
						backlinks: {},
						occurredAt: DateTime.add(base, { seconds: i }),
					})
				)
			)
		)
	)

type FeedLayer = Layer.Layer<Feed.EventFeed, unknown, EventStoreReader | Sequenced>

const ALL = new Set(["A", "B"])

/**
 * A memory store holding 20 events, the feed `feedLayer` builds over it, then 12 more events: the window the feed
 * keeps once it holds the head, a take from just after its start (older than a small window) and one from just
 * below the head.
 */
const observe = (feedLayer: FeedLayer) =>
	Effect.scoped(
		Effect.gen(function* () {
			yield* appendMany(1, 20)
			const feed = Context.get(yield* Layer.build(feedLayer), Feed.EventFeed)
			const start = yield* SubscriptionRef.get(feed.position)
			yield* appendMany(21, 12)
			const head = yield* feed.awaitAbove(start + 11)
			const window = yield* feed.window
			const older = yield* feed.take("older", start + 1, ALL, head, 100)
			const recent = yield* feed.take("recent", head - 2, ALL, head, 100)
			return {
				start,
				head,
				held: Arr.map(window.entries, (e) => e.seq),
				older: { source: older.source, first: Arr.map(older.items, (i) => sequenceOf(i))[0] },
				recent: { source: recent.source, items: Arr.map(recent.items, (i) => sequenceOf(i)) },
			}
		})
	).pipe(Effect.provide(Memory.layer(registry)))

const under = (layer: FeedLayer, config: unknown): FeedLayer =>
	layer.pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(config))))

/** Sets an environment variable while `body` runs, and restores it after. */
const withEnv = <A, E, R>(name: string, value: string, body: Effect.Effect<A, E, R>) =>
	Effect.acquireUseRelease(
		Effect.sync(() => {
			const before = process.env[name]
			process.env[name] = value
			return before
		}),
		() => body,
		(before) =>
			Effect.sync(() => {
				if (before === undefined) delete process.env[name]
				else process.env[name] = before
			})
	)

describe("#199: the feed's options from Config", () => {
	it.live(
		"#199: Feed.layerConfig reads the feed's options from Config under feed",
		() =>
			Effect.gen(function* () {
				const layerConfig: FeedLayer = Feed.layerConfig

				// { feed: { windowEvents: 7 } }: at most the last 7 events in the window, older positions from the store.
				const seven = yield* observe(under(layerConfig, { feed: { windowEvents: 7 } }))
				expect(seven.held.length).toBeLessThanOrEqual(7)
				expect(seven.held.length).toBeGreaterThan(0)
				expect(Arr.every(seven.held, (seq) => seq > seven.head - 7)).toBe(true)
				expect(seven.older).toEqual({ source: "database", first: seven.start + 2 })
				expect(seven.recent).toEqual({ source: "window", items: [seven.head - 1, seven.head] })

				// { feed: { windowEvents: 3, fillBatch: 2 } }: at most 3.
				const three = yield* observe(under(layerConfig, { feed: { windowEvents: 3, fillBatch: 2 } }))
				expect(three.held.length).toBeLessThanOrEqual(3)
				expect(three.held.length).toBeGreaterThan(0)
				expect(Arr.every(three.held, (seq) => seq > three.head - 3)).toBe(true)
				expect(three.older).toEqual({ source: "database", first: three.start + 2 })
				expect(three.recent).toEqual({ source: "window", items: [three.head - 1, three.head] })

				// An empty provider: Feed's defaults, as Feed.layer({}).
				const defaults = yield* observe(under(layerConfig, {}))
				expect(defaults).toEqual(yield* observe(Feed.layer({})))

				// The environment is not read: FEED_WINDOW_EVENTS=1 leaves the configured window at 7.
				const planted = yield* withEnv(
					"FEED_WINDOW_EVENTS",
					"1",
					observe(under(layerConfig, { feed: { windowEvents: 7 } }))
				)
				expect(planted.held.length).toBe(7)
			}),
		30_000
	)
})

const parse = (provider: ConfigProvider.ConfigProvider) => Effect.runSync(Effect.result(Feed.config.parse(provider)))

describe("#199: Feed.config, key by key", () => {
	it("reads each of the nine options under feed, and leaves out the absent ones", () => {
		const read = parse(
			ConfigProvider.fromUnknown({
				feed: {
					windowEvents: 7,
					windowBytes: 1_024,
					bytesFactor: 2.5,
					eventOverheadBytes: 512,
					catchUpConcurrency: 6,
					catchUpReserved: [2, 1, 0],
					fillBatch: 50,
					pollInterval: "3 seconds",
					stallWarnAfter: "1 minute",
				},
			})
		)
		expect(Result.isSuccess(read)).toBe(true)
		if (!Result.isSuccess(read)) return
		const { pollInterval, stallWarnAfter, ...plain } = read.success
		expect(plain).toEqual({
			windowEvents: 7,
			windowBytes: 1_024,
			bytesFactor: 2.5,
			eventOverheadBytes: 512,
			catchUpConcurrency: 6,
			catchUpReserved: [2, 1, 0],
			fillBatch: 50,
		})
		expect([pollInterval, stallWarnAfter].map((d) => Duration.toMillis(Duration.fromInputUnsafe(d!)))).toEqual([
			3_000, 60_000,
		])
		expect(parse(ConfigProvider.fromUnknown({ feed: { fillBatch: 50 } }))).toEqual(Result.succeed({ fillBatch: 50 }))
		expect(parse(ConfigProvider.fromUnknown({}))).toEqual(Result.succeed({}))
	})

	it("catchUpReserved: three integers as a list or keys 0 to 2; any other shape fails", () => {
		const reserved = (provider: ConfigProvider.ConfigProvider) =>
			Result.map(parse(provider), (options) => options.catchUpReserved)
		expect(reserved(ConfigProvider.fromEnv({ env: { feed_catchUpReserved_0: "1", feed_catchUpReserved_1: "0", feed_catchUpReserved_2: "2" } }))).toEqual(
			Result.succeed([1, 0, 2])
		)
		for (const provider of [
			ConfigProvider.fromUnknown({ feed: { catchUpReserved: "1,0,0" } }),
			ConfigProvider.fromEnv({ env: { feed_catchUpReserved: "1,0,0" } }),
			ConfigProvider.fromEnv({ env: { feed_catchUpReserved: "[1,0,0]" } }),
			ConfigProvider.fromEnv({ env: { feed_catchUpReserved: "1,0" } }),
			ConfigProvider.fromUnknown({ feed: { catchUpReserved: [1, 0] } }),
			ConfigProvider.fromEnv({ env: { feed_catchUpReserved_0: "1", feed_catchUpReserved_1: "0" } }),
		]) {
			const read = parse(provider)
			expect(Result.isFailure(read) && read.failure._tag).toBe("ConfigError")
		}
	})
})

// ============================================================================
// The range read on a store without readRange
// ============================================================================

/**
 * The memory store's reader, with the events at `hidden` reported as rows it cannot decode instead of delivered, in
 * stream order, as a store reports a row whose payload no longer decodes. `queries` counts the reads it serves.
 */
const hiding = (
	reader: EventStoreReaderShape,
	hidden: ReadonlySet<number>,
	queries: { count: number }
): EventStoreReaderShape => ({
	...reader,
	query: ((filter: never, options?: { readonly onUndecodable?: (u: UndecodableEvent) => Effect.Effect<void> }) =>
		Effect.map(
			(reader.query as unknown as (
				f: never,
				o?: unknown
			) => Effect.Effect<Stream.Stream<{ readonly id: string; readonly tag: string }, unknown>, unknown>)(
				filter,
				options
			).pipe(Effect.tap(() => Effect.sync(() => void (queries.count += 1)))),
			(stream) =>
				Stream.filterEffect(stream, (event) => {
					const seq = sequenceOf(event as never)
					if (!hidden.has(seq)) return Effect.succeed(true)
					const marker = new UndecodableEvent({
						sequenceNumber: seq,
						eventId: event.id,
						tag: event.tag,
						reason: "PAYLOAD",
						detail: "hidden by the test",
					})
					return Effect.as(options?.onUndecodable?.(marker) ?? Effect.void, false)
				})
		)) as unknown as EventStoreReaderShape["query"],
})

/** A range read as the tests compare it: each row's sequence and kind, and how far the read is complete. */
interface Seen {
	readonly seqs: ReadonlyArray<readonly [number, "event" | "marker"]>
	readonly complete: number
}

/** `count` events in a memory store (tag B at odd positions, A at even), then reads through `readRangeOf`'s fallback. */
const ranges = (
	count: number,
	hidden: ReadonlySet<number>,
	reads: (
		read: (options: RangeReadOptions) => Effect.Effect<Seen, StorageFailure>,
		queries: { readonly count: number }
	) => Effect.Effect<void, StorageFailure>
) =>
	Effect.gen(function* () {
		yield* appendMany(1, count)
		const reader = yield* EventStoreReader
		const sequenced = yield* Sequenced
		const queries = { count: 0 }
		// Only `head`: the fallback is what a store without `readRange` reads through.
		const readRange = readRangeOf(hiding(reader, hidden, queries), { head: sequenced.head })
		yield* reads((options) =>
			Effect.map(
				readRange(options),
				(r): Seen => ({
					seqs: Arr.map(r.items, (i) => [sequenceOf(i.item), i.item instanceof UndecodableEvent ? "marker" : "event"] as const),
					complete: r.complete,
				})
			),
			queries
		)
	}).pipe(Effect.provide(Memory.layer(registry)))

describe("#199: ReadRange.readRangeOf's fallback over query", () => {
	it.effect("undecodable rows count towards the limit: cut at the limit-th row, the rest on the next read", () =>
		ranges(7, new Set([2, 4, 6, 7]), (read) =>
			Effect.gen(function* () {
				// 3 events (1, 3, 5) and 4 markers (2, 4, 6, 7), at most 5 rows.
				expect(yield* read({ after: 0, upTo: 7, limit: 5 })).toEqual({
					seqs: [
						[1, "event"],
						[2, "marker"],
						[3, "event"],
						[4, "marker"],
						[5, "event"],
					],
					complete: 5,
				})
				expect(yield* read({ after: 5, upTo: 7, limit: 5 })).toEqual({
					seqs: [
						[6, "marker"],
						[7, "marker"],
					],
					complete: 7,
				})
			})
		)
	)

	it.effect("limit events read: complete at the last of them, never upTo", () =>
		ranges(5, new Set(), (read) =>
			Effect.gen(function* () {
				// A at 2 and 4: exactly the limit, so the read cannot know nothing follows; the next read finds nothing.
				expect(yield* read({ after: 0, upTo: 5, tags: ["A"], limit: 2 })).toEqual({
					seqs: [
						[2, "event"],
						[4, "event"],
					],
					complete: 4,
				})
				expect(yield* read({ after: 4, upTo: 5, tags: ["A"], limit: 2 })).toEqual({ seqs: [], complete: 5 })
				// B at 1, 3 and 5: the third is read next, not skipped.
				expect(yield* read({ after: 0, upTo: 5, tags: ["B"], limit: 2 })).toEqual({
					seqs: [
						[1, "event"],
						[3, "event"],
					],
					complete: 3,
				})
				expect(yield* read({ after: 3, upTo: 5, tags: ["B"], limit: 2 })).toEqual({
					seqs: [[5, "event"]],
					complete: 5,
				})
			})
		)
	)

	it.effect("tags the store does not know, no tags, and an empty range: nothing to read, and no query", () =>
		ranges(5, new Set(), (read, queries) =>
			Effect.gen(function* () {
				// Nothing to read: complete at once, without asking the store.
				expect(yield* read({ after: 0, upTo: 5, tags: ["Z"], limit: 10 })).toEqual({ seqs: [], complete: 5 })
				expect(yield* read({ after: 0, upTo: 5, tags: [], limit: 10 })).toEqual({ seqs: [], complete: 5 })
				expect(yield* read({ after: 5, upTo: 5, limit: 10 })).toEqual({ seqs: [], complete: 5 })
				expect(yield* read({ after: 5, upTo: 3, limit: 10 })).toEqual({ seqs: [], complete: 5 })
				expect(queries.count).toBe(0)
				// An unknown tag beside a known one: the known one is read, once.
				expect(yield* read({ after: 0, upTo: 5, tags: ["Z", "A"], limit: 10 })).toEqual({
					seqs: [
						[2, "event"],
						[4, "event"],
					],
					complete: 5,
				})
				expect(queries.count).toBe(1)
			})
		)
	)
})
