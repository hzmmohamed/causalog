/**
 * The device's options and string literals (#535, SY-9): times as `DateTime`
 * and `Duration`, never epoch numbers, and one casing for the device's string
 * enums.
 *
 * - a push drain's deadline is an instant on the Effect clock, and optional;
 * - a selection's freshness takes a duration (a number still means
 *   milliseconds);
 * - a run's duration is a `Duration`, while the stream-state record keeps its
 *   stored key and unit, so a record a device stored before still reads;
 * - the failure kinds are the stop reasons' words (`UNREACHABLE`,
 *   `STORAGE_FAILED`), a push batch's tier is screaming snake, and a push
 *   window's `_tag` is Pascal.
 */
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Duration, Effect, HashMap, Layer, Option, Schema as S, SubscriptionRef } from "effect"
import { TestClock } from "effect/testing"

import { DraftEventChain } from "../../../causalog/src/DraftEventChain.js"
import { EventStore } from "../../../causalog/src/EventStore.js"
import { Memory } from "../../../causalog/src/memory.js"
import * as Model from "../../../causalog/src/Model.js"
import * as Registry from "../../../causalog/src/Registry.js"
import { StorageUnreachable } from "../../../causalog/src/StoreErrors.js"
import { Hub, HubUnreachable, SyncQueue } from "../../../causalog/src/SyncPorts.js"
import { libraryRegistry } from "../../../causalog/src/test/libraryFixture.js"
import { pendingEvents } from "../../../causalog/src/test/pendingEvents.js"
import * as Device from "../device.js"
import { inProcess, stubHub } from "./hubInProcess.js"
import { trustedServer } from "./trustedServer.js"

import type { StreamStateKV } from "../../../causalog/src/SyncPorts.js"

const { PushScheduler, PushWorker, ReplicationStream, Replicator, StreamState, Sync } = Device

const registry = Registry.define({
	Notes: {
		Noted: { payload: { text: S.String }, oneFactPer: ["text"], authoring: "device" },
	},
})

const { Filter } = Model.kit(registry)

const budget = { batchSize: 10, maxEventsPerBatch: 100 }

/** Appends one Noted to the store in context. */
const note = (text: string) =>
	Effect.flatMap(EventStore, (store) =>
		store.append(DraftEventChain.make(registry).add("note", { tag: "Noted", payload: { text }, backlinks: {} }))
	)

/** A hub in process, on its own memory store. */
const realHub = () =>
	inProcess("device-1").pipe(
		Layer.provide(Layer.fresh(trustedServer).pipe(Layer.provide(Layer.fresh(Memory.layer(registry)))))
	)

/** The device: its memory store and push scheduler (origin "device-1"), talking to `hub`. */
const device = (hub: Layer.Layer<Hub>) =>
	Layer.mergeAll(PushScheduler.layer("device-1"), hub).pipe(Layer.provideMerge(Layer.fresh(Memory.layer(registry))))

/** A queue whose reads fail: the device's own storage is broken. */
const brokenQueue = Layer.succeed(SyncQueue, {
	getPendingChains: () => Effect.fail(new StorageUnreachable({ message: "disk I/O error" })),
	recordSyncOutcome: () => Effect.void,
})

/**
 * The first health of `health` that names a failure kind. The worker's fiber runs while this yields, with the test
 * clock still, so it waits on the worker, never on time; after `bound` yields with no failure kind it fails, saying so.
 */
const firstFailure = (health: SubscriptionRef.SubscriptionRef<Device.PushWorker.SyncHealth>, bound = 10_000) =>
	Effect.gen(function* () {
		for (let i = 0; i < bound; i++) {
			const current = yield* SubscriptionRef.get(health)
			if (current.failureKind !== undefined) return current
			yield* Effect.yieldNow
		}
		return yield* Effect.die(new Error(`the worker's health named no failure kind after ${bound} yields`))
	})

/** The instant the stream-state records are stamped with. */
const AT = DateTime.makeUnsafe("2026-09-21T14:32:00Z")
const after = (seconds: number) => DateTime.add(AT, { seconds })

/** A Map-backed {@link StreamStateKV}, its map open to the test. */
const memoryKv = () => {
	const data = new Map<string, string>()
	const kv: StreamStateKV = {
		getString: (key) => Option.fromNullishOr(data.get(key)),
		set: (key, value) => void data.set(key, value),
		remove: (key) => data.delete(key),
		getAllKeys: () => [...data.keys()],
	}
	return { data, kv }
}

/** A selection of one seed, and the seed's key. */
const SEED = { eventTag: "Noted", payloadPredicate: true, tracesTo: {} } as const
const SELECTION = new ReplicationStream.ReplicationStreamDescriptor({
	name: "notes",
	seeds: [SEED],
	key: ReplicationStream.deriveStreamKey("notes", [SEED]),
})
const SEED_KEY = ReplicationStream.deriveSeedKey(SEED)

/** A run of {@link SELECTION} that moved 5 events, its duration aside. */
const movedFive = {
	streamKey: SELECTION.key,
	seedsSeen: 3,
	ancestorsSeen: 7,
	fetched: 5,
	alreadyLocal: 0,
	remoteCounts: { [SEED_KEY]: 42 },
	convergedAt: AT,
}

/** A selection with no runs whose two seeds both converged at {@link AT}. */
const convergedTwice: Device.StreamState.SelectionState = {
	key: ReplicationStream.deriveStreamKey("pair", []),
	lastProbeAt: Option.none(),
	runs: [],
	seedKeys: ["seed-a", "seed-b"],
	converged: HashMap.make(
		["seed-a", { convergedAt: AT, remoteCount: 3 }],
		["seed-b", { convergedAt: AT, remoteCount: 4 }]
	),
}

/** A stored run, in main's stored form: `durationMs`, in milliseconds. */
const storedRun = (fetched: number, durationMs = 75) => ({
	at: "2026-09-21T14:32:00.000Z",
	seedsSeen: 3,
	ancestorsSeen: 7,
	fetched,
	durationMs,
})

/** A selection record and its seed's watermark, as raw JSON in main's stored form. */
const storeRaw = (data: Map<string, string>, runs: ReadonlyArray<ReturnType<typeof storedRun>>) => {
	data.set(
		`ges:ss:${SELECTION.key}`,
		JSON.stringify({ key: SELECTION.key, lastProbeAt: "2026-09-21T14:32:00.000Z", runs })
	)
	data.set(`ges:sw:${SEED_KEY}`, JSON.stringify({ convergedAt: "2026-09-21T14:32:00.000Z", remoteCount: 42 }))
}

/** The stream-state store over `kv`. */
const storeOver = (kv: StreamStateKV) => Effect.provide(StreamState.StreamStateStore, StreamState.layerKv(kv))

/** The library's hub, with five books, for a replicator's run. */
const catalogHub = Effect.gen(function* () {
	const ctx = yield* Layer.build(trustedServer.pipe(Layer.provideMerge(Memory.layer(libraryRegistry))))
	yield* Effect.forEach(Array.from({ length: 5 }, (_, i) => i), (i) =>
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
	return Layer.succeed(Hub, yield* Effect.provide(Hub, inProcess().pipe(Layer.provide(Layer.succeedContext(ctx)))))
})

/** Every book: roots, so the run fetches only the selection's own events. */
const BOOK_SEED = { eventTag: "BookAdded", payloadPredicate: true, tracesTo: {} } as const
const BOOKS = new ReplicationStream.ReplicationStreamDescriptor({
	name: "books",
	seeds: [BOOK_SEED],
	key: ReplicationStream.deriveStreamKey("books", [BOOK_SEED]),
})

/** A hub whose every call fails as unreachable. */
const unreachable = () => Effect.fail(new HubUnreachable({ message: "link down" }))
const downHub = stubHub({
	handshake: unreachable,
	submit: unreachable,
	fetchEvent: unreachable,
	fetchByFilter: unreachable,
	fetchAliases: unreachable,
})

/** A device's connection to the hub `hub` gives. */
const connectionTo = (hub: Layer.Layer<Hub>): Device.Sync.HubConnection => ({
	connect: () => Effect.provide(Hub, hub),
})

/** The assembled device over `hub`, pulling nothing, its state in memory. */
const assembled = (hub: Layer.Layer<Hub>) =>
	Sync.layerDevice(registry, {
		origin: "device-1",
		hub: connectionTo(hub),
		push: { selectors: [] },
		pull: [],
		state: Sync.layerStateInMemory,
	})

describe("#535: the device's options", () => {
	it.effect.fails("#535: a push drain stops at a deadline given as an instant", () =>
		Effect.gen(function* () {
			yield* Effect.gen(function* () {
				yield* note("a")
				yield* TestClock.adjust(Duration.seconds(10))
				// @ts-expect-error #535: not built yet
				const drained = yield* PushWorker.drainPending({ ...budget, deadline: DateTime.makeUnsafe(5_000) })
				expect(drained).toEqual({ cycles: 0, acked: 0, stoppedBy: "DEADLINE" })
				expect(yield* pendingEvents).toHaveLength(1)
			}).pipe(Effect.provide(device(realHub())))

			yield* Effect.gen(function* () {
				yield* note("a")
				// @ts-expect-error #535: not built yet
				const drained = yield* PushWorker.drainPending({ ...budget, deadline: DateTime.makeUnsafe(60_000) })
				expect(drained).toMatchObject({ acked: 1, stoppedBy: "DONE" })
			}).pipe(Effect.provide(device(realHub())))

			yield* Effect.gen(function* () {
				yield* note("a")
				yield* note("b")
				// @ts-expect-error #535: not built yet
				const drained = yield* PushWorker.drainPending(budget)
				expect(drained).toMatchObject({ acked: 2, stoppedBy: "DONE" })
			}).pipe(Effect.provide(device(realHub())))
		})
	)

	it.fails("#535: a selection's freshness is measured with a duration", () => {
		// @ts-expect-error #535: not built yet
		expect(StreamState.isFresh(convergedTwice, after(30), "1 minute")).toBe(true)
		// @ts-expect-error #535: not built yet
		expect(StreamState.isFresh(convergedTwice, after(90), "1 minute")).toBe(false)

		// @ts-expect-error #535: not built yet
		expect(StreamState.isFresh(convergedTwice, after(10), Duration.seconds(20))).toBe(true)
		// @ts-expect-error #535: not built yet
		expect(StreamState.isFresh(convergedTwice, after(30), Duration.seconds(20))).toBe(false)
	})

	it.effect.fails("#535: a run's duration is a Duration, and its record keeps the stored form", () =>
		Effect.gen(function* () {
			for (const millis of [120, 250]) {
				const { data, kv } = memoryKv()
				const store = yield* storeOver(kv)
				// @ts-expect-error #535: not built yet
				yield* store.recordRun({ ...movedFive, duration: Duration.millis(millis) })
				const keys = [...data.keys()].filter((key) => key.startsWith("ges:ss:"))
				expect(keys).toHaveLength(1)
				const run = JSON.parse(data.get(keys[0]!)!).runs[0]
				expect(run.durationMs).toBe(millis)
				expect("duration" in run).toBe(false)
				const read = yield* store.get(SELECTION)
				// @ts-expect-error #535: not built yet
				expect(Duration.equals(read.runs[0]!.duration, Duration.millis(millis))).toBe(true)
			}

			// A record in main's stored form.
			const { data, kv } = memoryKv()
			storeRaw(data, [storedRun(5, 75)])
			const read = yield* (yield* storeOver(kv)).get(SELECTION)
			expect(read.runs).toHaveLength(1)
			// @ts-expect-error #535: not built yet
			expect(Duration.equals(read.runs[0]!.duration, Duration.millis(75))).toBe(true)

			// A replicator's run answers its duration as a Duration.
			const hub = yield* catalogHub
			const stats = yield* Effect.gen(function* () {
				return yield* (yield* Replicator.Replicator).run(BOOKS)
			}).pipe(
				Effect.provide(
					Replicator.layer.pipe(
						Layer.provideMerge(StreamState.layerMemory),
						Layer.provideMerge(Layer.mergeAll(Memory.layer(libraryRegistry), hub))
					)
				)
			)
			expect(stats.fetched).toBe(5)
			// @ts-expect-error #535: not built yet
			expect(Duration.isDuration(stats.duration)).toBe(true)
			expect("durationMs" in stats).toBe(false)
		}).pipe(Effect.scoped),
		30_000
	)

	it.effect.fails("#535: a failing link is reported in the stop reasons' casing", () =>
		Effect.gen(function* () {
			const workerHealth = Effect.gen(function* () {
				const context = yield* Layer.build(PushWorker.layer({ ...budget, idleInterval: Duration.seconds(5) }))
				return yield* firstFailure((yield* Effect.provide(PushWorker.PushWorker, context)).health)
			})

			// The worker, over a hub that does not answer.
			const offline = yield* Effect.gen(function* () {
				yield* note("a")
				return yield* workerHealth
			}).pipe(
				Effect.scoped,
				Effect.provide(device(stubHub({ submit: () => Effect.fail(new HubUnreachable({ message: "offline" })) })))
			)
			expect(offline.failureKind).toBe("UNREACHABLE")

			// The worker, over a queue whose reads fail.
			const broken = yield* workerHealth.pipe(
				Effect.scoped,
				Effect.provide(
					Layer.mergeAll(PushScheduler.layer("device-1"), stubHub({})).pipe(Layer.provideMerge(brokenQueue))
				)
			)
			expect(broken.failureKind).toBe("STORAGE_FAILED")

			// The assembled device, over a hub whose every call fails as unreachable.
			yield* Effect.gen(function* () {
				yield* note("a")
				const report = yield* Sync.drain({ within: "10 seconds" })
				expect((yield* Sync.health).failureKind).toBe("UNREACHABLE")
				expect(report.pushed.stoppedBy).toBe("UNREACHABLE")
			}).pipe(Effect.provide(assembled(downHub).pipe(Layer.provideMerge(Layer.fresh(Memory.layer(registry))))))

			// The assembled device, over a queue whose reads fail.
			yield* Effect.gen(function* () {
				yield* note("a")
				const report = yield* Sync.drain({ within: "10 seconds" })
				expect((yield* Sync.health).failureKind).toBe("STORAGE_FAILED")
				expect(report.pushed.stoppedBy).toBe("STORAGE_FAILED")
			}).pipe(
				Effect.provide(
					assembled(realHub()).pipe(
						Layer.provide(
							Layer.effect(
								SyncQueue,
								Effect.map(SyncQueue, (queue) => ({
									...queue,
									getPendingChains: () => Effect.fail(new StorageUnreachable({ message: "disk I/O error" })),
								}))
							)
						),
						Layer.provideMerge(Layer.fresh(Memory.layer(registry)))
					)
				)
			)
		})
	)

	it.effect.fails("#535: a push batch names its rung in one casing, and a window's tag is Pascal", () =>
		Effect.gen(function* () {
			yield* note("a")
			yield* note("b")

			const residual = yield* PushScheduler.make("device-1", { selectors: [] })
			const fromResidual = Option.getOrThrow(yield* residual.nextBatch(10))
			expect(fromResidual.tier).toBe("RESIDUAL")
			expect(fromResidual.source).toBe("residual")

			const selected = yield* PushScheduler.make("device-1", {
				selectors: [{ name: "b-notes", filter: Filter.tag("Noted").where({ text: "b" }), priority: 1 }],
			})
			expect(Option.getOrThrow(yield* selected.nextBatch(10)).tier).toBe("SELECTOR")

			const requested = yield* PushScheduler.make("device-1", { selectors: [] })
			yield* requested.requestSync({ name: "a-now", filter: Filter.tag("Noted").where({ text: "a" }) })
			expect(Option.getOrThrow(yield* requested.nextBatch(10)).tier).toBe("REQUESTED")

			const a = DateTime.makeUnsafe("2026-09-21T10:00:00Z")
			const b = DateTime.makeUnsafe("2026-09-21T12:00:00Z")
			expect(PushScheduler.allWindow._tag).toBe("All")
			expect(PushScheduler.since(Duration.hours(1))._tag).toBe("Since")
			expect(PushScheduler.olderThan(Duration.hours(4))._tag).toBe("OlderThan")
			expect(PushScheduler.between(a, b)._tag).toBe("Between")
		}).pipe(Effect.provide(Layer.fresh(Memory.layer(registry))))
	)
})

describe("#535: what must not move", () => {
	it.effect("#535: a stream-state record a device stored before still reads", () =>
		Effect.gen(function* () {
			const { data, kv } = memoryKv()
			storeRaw(data, [storedRun(5)])
			const store = yield* storeOver(kv)
			const state = yield* store.get(SELECTION)
			expect(state.runs).toHaveLength(1)
			expect(DateTime.toEpochMillis(state.runs[0]!.at)).toBe(DateTime.toEpochMillis(AT))
			expect(state.runs[0]!.fetched).toBe(5)
			expect(Option.map(state.lastProbeAt, DateTime.toEpochMillis)).toEqual(Option.some(DateTime.toEpochMillis(AT)))
			expect(StreamState.isCold(state)).toBe(false)
			expect(StreamState.recordedCounts(state)).toEqual({ [SEED_KEY]: 42 })
			expect(yield* store.all).toHaveLength(1)

			const three = memoryKv()
			storeRaw(three.data, [storedRun(1), storedRun(2), storedRun(3)])
			const runs = (yield* (yield* storeOver(three.kv)).get(SELECTION)).runs
			expect(runs.map((run) => run.fetched)).toEqual([1, 2, 3])
		})
	)

	it("#535: a freshness given in milliseconds is still read as milliseconds", () => {
		expect(StreamState.isFresh(convergedTwice, after(30), 60_000)).toBe(true)
		expect(StreamState.isFresh(convergedTwice, after(90), 60_000)).toBe(false)

		expect(StreamState.isFresh(convergedTwice, after(10), 20_000)).toBe(true)
		expect(StreamState.isFresh(convergedTwice, after(30), 20_000)).toBe(false)
	})
})
