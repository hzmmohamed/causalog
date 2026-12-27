/**
 * The durable stream state.
 *
 * What is tested here is the part persistence actually buys: a watermark that
 * survives a restart, so a scope whose seeds converged before can still report
 * itself converged while offline instead of failing. Everything else about
 * this store is a cache whose loss costs one probe.
 */
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Duration, Effect, Layer, Option } from "effect"

import {
	deriveSeedKey,
	deriveStreamKey,
	ReplicationStreamDescriptor,
} from "../device/ReplicationStream.js"
import {
	convergedAt,
	isCold,
	isFresh,
	layerKv,
	StreamStateStore,
	oldestSeedConvergedAt,
	recordedCounts,
	RUN_HISTORY_LIMIT,
	unconfirmedSeeds,
} from "../device/StreamState.js"

import { DraftEventChain } from "../../../causalog/src/DraftEventChain.js"
import { EventStore } from "../../../causalog/src/EventStore.js"
import { Memory } from "../../../causalog/src/memory.js"
import { Hub } from "../../../causalog/src/SyncPorts.js"
import { libraryRegistry } from "../../../causalog/src/test/libraryFixture.js"
import { Replicator, layer as replicatorLayer } from "../device/Replicator.js"
import * as StreamState from "../device/StreamState.js"
import { inProcess } from "./hubInProcess.js"

import type { StreamStateKV } from "../../../causalog/src/SyncPorts.js"
import type { StreamSeed } from "../device/ReplicationStream.js"
import { trustedServer } from "./trustedServer.js"
import type { RunStats } from "../device/Replicator.js"

const seed = (eventTag: string): StreamSeed => ({
	eventTag,
	payloadPredicate: true,
	tracesTo: {},
})

const scope = (name: string, seeds: ReadonlyArray<StreamSeed>) =>
	new ReplicationStreamDescriptor({
		name,
		seeds,
		key: deriveStreamKey(name, seeds),
	})

const A = seed("A")
const B = seed("B")
const C = seed("C")
const SCOPE = scope("scope", [A, B])

const AT = DateTime.makeUnsafe(Date.UTC(2026, 8, 21, 14, 32))

const runStats = (over: Partial<RunStats> = {}): RunStats => ({
	streamKey: SCOPE.key,
	seedsSeen: 3,
	ancestorsSeen: 7,
	fetched: 5,
	alreadyLocal: 1,
	duration: Duration.millis(120),
	remoteCounts: { [deriveSeedKey(A)]: 42, [deriveSeedKey(B)]: 7 },
	convergedAt: AT,
	...over,
})

/** A Map-backed {@link StreamStateKV}. */
const makeMemoryKV = (): StreamStateKV => {
	const data = new Map<string, string>()
	return {
		getString: (key) => Option.fromNullishOr(data.get(key)),
		set: (key, value) => void data.set(key, value),
		remove: (key) => data.delete(key),
		getAllKeys: () => [...data.keys()],
	}
}

describe("StreamState.layerKv", () => {
	it.effect("a watermark survives the store being rebuilt", () =>
		Effect.gen(function* () {
			const kv: StreamStateKV = makeMemoryKV()

			const first = yield* Effect.provide(StreamStateStore, layerKv(kv))
			yield* first.recordRun(runStats())

			// A new store over the same key-value store — what an app restart looks
			// like. Without this, an offline restart turns every converged scope
			// back into a hard failure: blocked because the process died, not
			// because anything changed.
			const second = yield* Effect.provide(StreamStateStore, layerKv(kv))
			const state = yield* second.get(SCOPE)

			expect(recordedCounts(state)).toEqual({
				[deriveSeedKey(A)]: 42,
				[deriveSeedKey(B)]: 7,
			})
			expect(isFresh(state, DateTime.makeUnsafe(Date.UTC(2026, 8, 21, 14, 32, 30)), 60_000)).toBe(
				true
			)
		})
	)

	it.effect("a seed added to a converged scope leaves the others converged", () =>
		Effect.gen(function* () {
			const store = yield* Effect.provide(StreamStateStore, layerKv(makeMemoryKV()))
			yield* store.recordRun(runStats())

			// The same scope with one more seed — a new key, as any definition
			// change is. Keyed by scope, this read as never converged and an
			// offline device failed outright while holding everything A and B had
			// ever pulled.
			const widened = scope("scope", [A, B, C])
			const state = yield* store.get(widened)

			expect(isCold(state)).toBe(false)
			expect(unconfirmedSeeds(state)).toEqual([deriveSeedKey(C)])
			// But the scope as a whole has not converged, so it must not skip the
			// probe on the strength of A and B alone.
			expect(Option.isNone(convergedAt(state))).toBe(true)
			expect(isFresh(state, AT, 60_000)).toBe(false)
			expect(oldestSeedConvergedAt(state)).toStrictEqual(Option.some(AT))
		})
	)

	it.effect("an unknown scope reads as cold, with nothing to probe against", () =>
		Effect.gen(function* () {
			const store = yield* Effect.provide(StreamStateStore, layerKv(makeMemoryKV()))
			const state = yield* store.get(SCOPE)
			// Cold has to stay distinguishable from "converged with no counts": the
			// probe treats no recorded counts as stale, so a store that
			// materialised empty watermarks on read would claim a convergence that
			// never happened.
			expect(isCold(state)).toBe(true)
			expect(recordedCounts(state)).toBeUndefined()
		})
	)

	it.effect("a record it cannot parse is treated as absent, not as fatal", () =>
		Effect.gen(function* () {
			const kv = makeMemoryKV()
			kv.set(`ges:sw:${deriveSeedKey(A)}`, "{ not json at all")

			const store = yield* Effect.provide(StreamStateStore, layerKv(kv))
			// Refusing to start because a cache entry changed shape would be a
			// self-inflicted outage; the only real cost of ignoring it is a probe.
			expect(isCold(yield* store.get(SCOPE))).toBe(true)
		})
	)

	it.effect("the run ring is capped and newest-first", () =>
		Effect.gen(function* () {
			const store = yield* Effect.provide(StreamStateStore, layerKv(makeMemoryKV()))

			for (let i = 0; i < RUN_HISTORY_LIMIT + 5; i++) {
				yield* store.recordRun(
					runStats({
						convergedAt: DateTime.makeUnsafe(Date.UTC(2026, 8, 21, 10, i)),
						fetched: i + 1,
					})
				)
			}

			const runs = (yield* store.get(SCOPE)).runs
			expect(runs.length).toBe(RUN_HISTORY_LIMIT)
			expect(runs[0]?.fetched).toBe(RUN_HISTORY_LIMIT + 5)
		})
	)

	it.effect("a run that moved nothing leaves no ring entry", () =>
		Effect.gen(function* () {
			const store = yield* Effect.provide(StreamStateStore, layerKv(makeMemoryKV()))
			yield* store.recordRun(runStats({ fetched: 0 }))

			const state = yield* store.get(SCOPE)
			// Convergence advancing already says "we looked and agreed"; a ring
			// full of no-ops would bury the runs that actually moved data, which is
			// the only reason the ring exists on a phone with no remote logs.
			expect(state.runs).toEqual([])
			expect(Option.isSome(convergedAt(state))).toBe(true)
		})
	)

	it.effect("clear drops stream state and nothing else", () =>
		Effect.gen(function* () {
			const kv = makeMemoryKV()
			kv.set("ges:m:some-event", '{"tag":"X"}')

			const store = yield* Effect.provide(StreamStateStore, layerKv(kv))
			yield* store.recordRun(runStats())
			expect((yield* store.all).length).toBe(1)

			yield* store.clear
			expect((yield* store.all).length).toBe(0)
			expect(isCold(yield* store.get(SCOPE))).toBe(true)
			// The events share the key space, so a clear that reached them would
			// destroy the data it exists to describe.
			expect(Option.isSome(kv.getString("ges:m:some-event"))).toBe(true)
		})
	)
})

// ============================================================================
// #368 (SY-11): the replicator's stream state is a requirement
// ============================================================================

/** The library's hub, holding no events yet; `addBooks(from, n)` appends n books, numbered from `from`. */
const catalogHub = Effect.gen(function* () {
	const ctx = yield* Layer.build(trustedServer.pipe(Layer.provideMerge(Memory.layer(libraryRegistry))))
	const addBooks = (from: number, n: number) =>
		Effect.forEach(Array.from({ length: n }, (_, i) => from + i), (i) =>
			Effect.flatMap(EventStore, (store) =>
				store.append(
					DraftEventChain.make(libraryRegistry).add("book", {
						tag: "BookAdded",
						payload: { title: `Book ${i}`, isbn: `isbn-${i}` },
						backlinks: {},
					})
				)
			)
		).pipe(Effect.provide(ctx), Effect.orDie)
	const hub = yield* Effect.provide(Hub, inProcess().pipe(Layer.provide(Layer.succeedContext(ctx))))
	return { addBooks, hub: Layer.succeed(Hub, hub) }
})

/** The selection: every book (roots, so a run fetches only the selection's own events). */
const BOOKS = scope("books", [seed("BookAdded")])

/**
 * Three runs of {@link BOOKS} on one device whose replicator is given `state`: 5 books on the hub, none new, then
 * 3 more. For each run: what it fetched, the hub's head for the selection as of that run, and the record the given
 * state holds after it (its recorded counts, and the time it says the selection converged, against the run's own).
 */
const threeRuns = (state: Layer.Layer<StreamState.StreamStateStore>) =>
	Effect.gen(function* () {
		const { addBooks, hub } = yield* catalogHub
		yield* addBooks(0, 5)
		const device = replicatorLayer.pipe(Layer.provideMerge(state), Layer.provideMerge(Layer.mergeAll(Memory.layer(libraryRegistry), hub)))
		return yield* Effect.gen(function* () {
			const replicator = yield* Replicator
			const given = yield* StreamState.StreamStateStore
			const source = yield* Hub
			const runOnce = Effect.gen(function* () {
				const stats = yield* replicator.run(BOOKS)
				const head = (yield* source.fetchByFilter(BOOKS.seeds, 1)).totalCount
				const record = yield* given.get(BOOKS)
				const convergedAt = StreamState.oldestSeedConvergedAt(record)
				return {
					fetched: stats.fetched,
					head,
					recorded: StreamState.recordedCounts(record),
					atThisRun: Option.isSome(convergedAt) && DateTime.toEpochMillis(convergedAt.value) === DateTime.toEpochMillis(stats.convergedAt),
				}
			})
			const first = yield* runOnce
			const second = yield* runOnce
			yield* addBooks(5, 3)
			const third = yield* runOnce
			return [first, second, third]
		}).pipe(Effect.provide(device))
	}).pipe(Effect.scoped, Effect.orDie)

/** What {@link threeRuns} must answer: 5, 0 and 3 fetched, each run recorded at the hub's head (5, 5, 8). */
const RECORDED_RUNS = [5, 0, 3].map((fetched, i) => {
	const head = [5, 5, 8][i]!
	return { fetched, head, recorded: { [deriveSeedKey(seed("BookAdded"))]: head }, atThisRun: true }
})

describe("#368: the replicator's stream state", () => {
	it.effect(
		"#368: the replicator records its runs in the stream state it is given",
		() =>
			Effect.gen(function* () {
				const inMemory: Layer.Layer<StreamState.StreamStateStore> = StreamState.layerMemory
				expect(yield* threeRuns(inMemory)).toEqual(RECORDED_RUNS)

				const overKv: Layer.Layer<StreamState.StreamStateStore> = StreamState.layerKv(makeMemoryKV())
				expect(yield* threeRuns(overKv)).toEqual(RECORDED_RUNS)
			}),
		30_000
	)
})

describe("#368: StreamState.layerKv keeps the state in its key-value store", () => {
	it.effect(
		"a store rebuilt over the same key-value store reads what the replicator recorded",
		() =>
			Effect.gen(function* () {
				const kv = makeMemoryKV()
				expect(yield* threeRuns(StreamState.layerKv(kv))).toEqual(RECORDED_RUNS)

				// What a restart sees: a new store over the same backing, not the layer's own instance.
				const afterRestart = yield* Effect.provide(StreamStateStore, layerKv(kv))
				const record = yield* afterRestart.get(BOOKS)
				expect(recordedCounts(record)).toEqual({ [deriveSeedKey(seed("BookAdded"))]: 8 })
				expect(record.runs.map((run) => run.fetched)).toEqual([3, 5])
			}),
		30_000
	)
})
