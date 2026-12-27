/**
 * The key-value store's sync ports (T31, second half): outcomes recorded all
 * or nothing, `syncProgress` with its oldest pending time, one classification
 * read by the pending chains and the counts, and replication state kept in
 * the same backing.
 */
import { describe, expect, it } from "@effect/vitest"
import { Context, DateTime, Effect, Exit, Layer, Option, Schema as S } from "effect"

import { EventStore, Registry } from "causalog"
import { DraftEventChain, makeLineageEventFilter } from "causalog/store"
import type { EventIdBrand } from "causalog"
// The sync ports' keys and the stream state store are in no published entry yet (DR-15; they move with the
// sync package, PR132): read from the core's sources, as the SQLite tests do.
import { layerKv, StreamStateStore } from "../../../sync/src/device/StreamState.js"
import { SyncQueue, SyncStatus } from "../../../causalog/src/SyncPorts.js"

import { Kv, ListenableKeyValueStore, streamStateBacking } from "../index.js"
import type { EventNode } from "../Layout.js"
import { pendingNodes, syncProgressOf, syncStateOf } from "../SyncState.js"

const registry = Registry.define({
	Test: {
		Thing: { payload: { name: S.String }, oneFactPer: ["name"] },
		Part: { payload: { name: S.String }, backlinks: { thing: "Thing" }, oneFactPer: ["name"] },
	},
})

const things = makeLineageEventFilter(registry, "Thing")

const at = (iso: string) => DateTime.makeUnsafe(iso)

const appendThing = (name: string, occurredAt: DateTime.Utc) =>
	Effect.flatMap(EventStore, (store) =>
		store.append(
			DraftEventChain.make(registry).add("thing", { tag: "Thing", payload: { name }, backlinks: {}, occurredAt })
		)
	).pipe(Effect.map((result) => String(result.ids.thing)))

const appendPart = (thing: string, name: string) =>
	Effect.flatMap(EventStore, (store) =>
		store.append(
			DraftEventChain.make(registry)
				.add("part", (ctx) => ({
					tag: "Part",
					payload: { name },
					backlinks: { thing: ctx.input("thing", "Thing") },
					occurredAt: at("2026-01-05T00:00:00Z"),
				}))
				.provide({ thing: thing as EventIdBrand<"Thing"> })
		)
	).pipe(Effect.map((result) => String(result.ids.part)))

const pendingIds = Effect.flatMap(SyncQueue, (queue) => queue.getPendingChains("device-1")).pipe(
	Effect.map((chains) => chains.flatMap((chain) => chain.events.map((event) => String(event.id))).sort())
)

const pendingCount = Effect.flatMap(SyncStatus, (status) => status.syncProgress()).pipe(
	Effect.map((stats) => stats.reduce((n, s) => n + s.pending, 0))
)

/**
 * A memory backing whose second write of an event's record or sync mark fails: with
 * `setMany`, the call that would make it writes nothing; without, the
 * second `set` throws after the first is written. Armed only once the test
 * says so, so the appends before it go through.
 */
const failingOnSecondEventWrite = (withSetMany: boolean) => {
	const inner = ListenableKeyValueStore.memory()
	let armed = false
	let eventWrites = 0
	const count = (key: string) => {
		if (!armed || !/(event|synced):/.test(key)) return
		eventWrites += 1
		if (eventWrites === 2) throw new Error("disk full")
	}
	const store: ListenableKeyValueStore = {
		...inner,
		set: (key, value) => {
			count(key)
			inner.set(key, value)
		},
		...(withSetMany
			? {
					setMany: (entries) => {
						entries.forEach(([key]) => count(key))
						inner.setMany!(entries)
					},
				}
			: { setMany: undefined }),
	}
	return { store, inner, arm: () => (armed = true) }
}

describe("key-value store: recording a sync outcome", () => {
	it.effect("a backing that fails on the second write leaves the outcome unrecorded, with setMany", () =>
		Effect.gen(function* () {
			const { store, inner, arm } = failingOnSecondEventWrite(true)
			const during = yield* Effect.gen(function* () {
				const queue = yield* SyncQueue
				const a = yield* appendThing("a", at("2026-01-01T00:00:00Z"))
				const b = yield* appendThing("b", at("2026-01-02T00:00:00Z"))
				arm()
				const exit = yield* Effect.exit(queue.recordSyncOutcome([a, b], { _tag: "Synced" }))
				return { failed: Exit.isFailure(exit), pending: yield* pendingIds, counted: yield* pendingCount, a, b }
			}).pipe(Effect.provide(Kv.layer(registry, { store })))
			expect(during.failed).toBe(true)
			expect(during.pending).toEqual([during.a, during.b].sort())
			expect(during.counted).toBe(2)

			// Reopened over the same backing: both still pending.
			const reopened = yield* Effect.all({ pending: pendingIds, counted: pendingCount }).pipe(
				Effect.provide(Kv.layer(registry, { store: inner }))
			)
			expect(reopened).toEqual({ pending: during.pending, counted: 2 })
		})
	)

	it.effect("without setMany, a failure midway leaves the events written so far recorded", () =>
		Effect.gen(function* () {
			const { store, inner, arm } = failingOnSecondEventWrite(false)
			const during = yield* Effect.gen(function* () {
				const queue = yield* SyncQueue
				const a = yield* appendThing("a", at("2026-01-01T00:00:00Z"))
				const b = yield* appendThing("b", at("2026-01-02T00:00:00Z"))
				arm()
				const exit = yield* Effect.exit(queue.recordSyncOutcome([a, b], { _tag: "Synced" }))
				return { failed: Exit.isFailure(exit), pending: yield* pendingIds, counted: yield* pendingCount, b }
			}).pipe(Effect.provide(Kv.layer(registry, { store })))
			expect(during).toMatchObject({ failed: true, pending: [during.b], counted: 1 })

			const reopened = yield* Effect.all({ pending: pendingIds, counted: pendingCount }).pipe(
				Effect.provide(Kv.layer(registry, { store: inner }))
			)
			expect(reopened).toEqual({ pending: [during.b], counted: 1 })
		})
	)

	it.effect("a live second handle hears an outcome the first records", () =>
		Effect.gen(function* () {
			const backing = ListenableKeyValueStore.memory()
			yield* Effect.gen(function* () {
				// Built in this scope, so it keeps listening while the first writes.
				const services = yield* Layer.build(Kv.layer(registry, { store: backing }))
				const second = { status: Context.get(services, SyncStatus), queue: Context.get(services, SyncQueue) }
				const queue = yield* SyncQueue
				const a = yield* appendThing("a", at("2026-01-01T00:00:00Z"))
				yield* appendThing("b", at("2026-01-02T00:00:00Z"))
				yield* queue.recordSyncOutcome([a], { _tag: "Synced" })
				const stats = yield* second.status.syncProgress()
				expect(stats).toEqual([
					{
						tag: "Thing",
						uploaded: 1,
						pending: 1,
						blocked: 0,
						refused: 0,
						quarantined: 0,
						reasons: [],
						received: 0,
						localOnly: 0,
						oldestPendingAt: DateTime.toEpochMillis(at("2026-01-02T00:00:00Z")),
					},
				])
				const chains = yield* second.queue.getPendingChains("device-1")
				expect(chains.flatMap((chain) => chain.events.map((event) => String(event.id)))).not.toContain(a)
			}).pipe(Effect.provide(Kv.layer(registry, { store: backing })), Effect.scoped)
		})
	)
})

describe("key-value store: syncProgress", () => {
	it.effect("reports each tag's oldest pending occurredAt, and none once nothing pends", () =>
		Effect.gen(function* () {
			const status = yield* SyncStatus
			const queue = yield* SyncQueue
			const late = yield* appendThing("late", at("2026-01-03T00:00:00Z"))
			const early = yield* appendThing("early", at("2026-01-01T00:00:00Z"))
			const part = yield* appendPart(late, "p")
			const floor = (tag: string) =>
				Effect.map(status.syncProgress(), (stats) => stats.find((s) => s.tag === tag)?.oldestPendingAt)

			expect(yield* floor("Thing")).toBe(DateTime.toEpochMillis(at("2026-01-01T00:00:00Z")))
			expect(yield* floor("Part")).toBe(DateTime.toEpochMillis(at("2026-01-05T00:00:00Z")))
			yield* queue.recordSyncOutcome([early], { _tag: "Synced" })
			expect(yield* floor("Thing")).toBe(DateTime.toEpochMillis(at("2026-01-03T00:00:00Z")))
			yield* queue.recordSyncOutcome([late, part], { _tag: "Synced" })
			expect(yield* floor("Thing")).toBeNull()
			expect(yield* floor("Part")).toBeNull()
			expect(yield* Effect.flatMap(EventStore, (store) => store.count(things))).toBe(2)
		}).pipe(Effect.provide(Kv.layer(registry, { store: ListenableKeyValueStore.memory() })))
	)
})

/** A stored event for the classification's own cases. */
const node = (id: string, over: Partial<EventNode> = {}): EventNode => ({
	id,
	tag: "Thing",
	payload: { name: id },
	backlinks: {},
	flatIds: [],
	backlinkPaths: {},
	sequenceNumber: 1,
	occurredAt: at("2026-01-01T00:00:00Z"),
	persistedAt: at("2026-01-01T00:00:00Z"),
	isReplicated: false,
	isSynced: false,
	...over,
})

describe("key-value store: one sync classification", () => {
	// Nothing parks while `Synced` is the only outcome (PR133 adds those that
	// do), so a parked event is given to the classification directly.
	const nodes = [
		node("parked", { occurredAt: at("2026-01-01T00:00:00Z"), sequenceNumber: 1 }),
		node("behind", { tag: "Part", flatIds: ["parked"], backlinks: { thing: "parked" }, sequenceNumber: 2 }),
		node("free", { occurredAt: at("2026-01-02T00:00:00Z"), sequenceNumber: 3 }),
		node("freePart", { tag: "Part", flatIds: ["free"], backlinks: { thing: "free" }, sequenceNumber: 4, occurredAt: at("2026-01-04T00:00:00Z") }),
		node("synced", { isSynced: true, sequenceNumber: 5 }),
		node("received", { isReplicated: true, isSynced: true, sequenceNumber: 6 }),
		node("draft", { tag: "Draft", sequenceNumber: 7 }),
	]
	const context = { localOnly: new Set(["Draft"]), parked: new Set(["parked"]) }

	it("a parked event and what descends from it are blocked; the rest pend", () => {
		expect(Object.fromEntries(nodes.map((n) => [n.id, syncStateOf(n, context)]))).toEqual({
			parked: "blocked",
			behind: "blocked",
			free: "pending",
			freePart: "pending",
			synced: "uploaded",
			received: "received",
			draft: "localOnly",
		})
	})

	it("the pending selection and the counts agree on a store with a parked event", () => {
		const pending = pendingNodes(nodes, context)
		const stats = syncProgressOf(nodes, context)
		expect(pending.map((n) => n.id)).toEqual(["free", "freePart"])
		expect(stats.reduce((n, s) => n + s.pending, 0)).toBe(pending.length)
		expect(stats.reduce((n, s) => n + s.blocked, 0)).toBe(2)
		// Every event is counted exactly once.
		expect(stats.reduce((n, s) => n + s.uploaded + s.pending + s.blocked + s.received + s.localOnly, 0)).toBe(
			nodes.length
		)
		// The floor is the oldest sendable event, not the older parked one.
		expect(stats.find((s) => s.tag === "Thing")?.oldestPendingAt).toBe(DateTime.toEpochMillis(at("2026-01-02T00:00:00Z")))
		expect(stats.find((s) => s.tag === "Part")?.oldestPendingAt).toBe(DateTime.toEpochMillis(at("2026-01-04T00:00:00Z")))
	})
})

describe("key-value store: replication state in the same backing", () => {
	it.effect("stream state persists across a reopen, beside the events, and clearing it keeps them", () =>
		Effect.gen(function* () {
			const backing = ListenableKeyValueStore.memory()
			yield* appendThing("a", at("2026-01-01T00:00:00Z")).pipe(Effect.provide(Kv.layer(registry, { store: backing })))

			const first = yield* Effect.provide(StreamStateStore, layerKv(streamStateBacking(backing)))
			yield* first.writeCursor("seed-1", "cursor-42")
			expect(backing.keys("causalog:stream:")).toHaveLength(1)

			const second = yield* Effect.provide(StreamStateStore, layerKv(streamStateBacking(backing)))
			expect(yield* second.readCursor("seed-1")).toEqual(Option.some("cursor-42"))

			yield* second.clear
			expect(yield* second.readCursor("seed-1")).toEqual(Option.none())
			expect(backing.keys("causalog:stream:")).toEqual([])
			const count = yield* Effect.flatMap(EventStore, (store) => store.count(things)).pipe(
				Effect.provide(Kv.layer(registry, { store: backing }))
			)
			expect(count).toBe(1)
		})
	)
})
