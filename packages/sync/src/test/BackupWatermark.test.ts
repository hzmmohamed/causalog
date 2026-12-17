/**
 * The backup-safe watermark (T51, `docs/architecture/operations.md` §1): a
 * device deletes a synced event only once the hub has declared it below its
 * backup-safe watermark, and after a restore (a new hub instance seen in the
 * handshake) offers again every synced event above the watermark it last
 * recorded, so the hub loses nothing.
 *
 * The restore is store-level, in memory (R2A-24): the hub store's events are
 * copied (the snapshot), more syncs happen, then the hub is rebuilt on a new
 * memory store (a new instance id) holding only the snapshot. The export-based
 * drill is BK01's (0.3).
 */
import { describe, expect, it } from "@effect/vitest"
import { Context, Effect, Layer, Option, Ref, Schema as S } from "effect"

import * as Causalog from "../../../causalog/src/index.js"

import { DraftEventChain } from "../../../causalog/src/DraftEventChain.js"
import * as Registry from "../../../causalog/src/Registry.js"
import { EventStore, EventStoreReader } from "../../../causalog/src/EventStore.js"
import { Memory } from "../../../causalog/src/memory.js"
import * as Model from "../../../causalog/src/Model.js"
import * as Queries from "../../../causalog/src/Queries.js"
import { sequencePosition } from "../../../causalog/src/Position.js"
import { Prunable, Sequenced } from "../../../causalog/src/StoreCapabilities.js"
import { Hub, SyncInbox, SyncStatus, SyncWatermark } from "../../../causalog/src/SyncPorts.js"
import { PushSchedulerLive } from "../device/PushScheduler.js"
import { handshake, pushOnce } from "../device/SyncClient.js"
import { handshakeRequest } from "../protocol/SyncProtocol.js"
import { layerTrusted, SyncServer } from "../hub/SyncServer.js"
import { inProcess } from "./hubInProcess.js"

import type { Scope } from "effect"
import type { EventIdBrand } from "../../../causalog/src/GraphNode.js"
import type { FetchEventResponse, HubService } from "../../../causalog/src/SyncPorts.js"

const registry = Registry.define({
	Notes: {
		Noted: { payload: { text: S.String }, oneFactPer: ["text"], authoring: "device" },
		Answered: { payload: { text: S.String }, backlinks: { note: "Noted" }, oneFactPer: ["text", "note"], authoring: "device" },
	},
})

const budget = { batchSize: 10, maxEventsPerBatch: 100 }

const note = (text: string) =>
	Effect.flatMap(EventStore, (store) =>
		store.append(DraftEventChain.create(registry).add("note", { tag: "Noted", payload: { text }, backlinks: {} }))
	).pipe(Effect.map((r) => String(r.ids.note)))

const answer = (text: string, noteId: string) =>
	Effect.flatMap(EventStore, (store) =>
		store.append(
			DraftEventChain.create(registry).add("answer", {
				tag: "Answered",
				payload: { text },
				backlinks: { note: noteId as EventIdBrand<"Noted"> },
			})
		)
	).pipe(Effect.map((r) => String(r.ids.answer)))

/** Pushes until nothing is eligible. */
const drain = Effect.gen(function* () {
	for (let i = 0; i < 10; i++) {
		const cycle = yield* pushOnce(budget)
		if (cycle._tag === "Idle") return
		if (cycle._tag !== "Sent") return yield* Effect.die(`push stopped: ${JSON.stringify(cycle)}`)
	}
})

const refusalOf = (ids: ReadonlyArray<string>) =>
	Effect.flatMap(Prunable, (prunable) =>
		prunable.deleteEvents(ids).pipe(
			Effect.flip,
			Effect.map((e) => (e._tag === "EventDeletionRefused" ? e.refused.map((r) => r.reason) : [e._tag]))
		)
	)

type HubContext = Context.Context<SyncServer | SyncInbox | Sequenced | EventStore>

describe("the backup-safe watermark (T51)", () => {
	it.effect(
		"a hub restored from a snapshot under a new instance gets every event back from the devices, and devices delete only below the watermark",
		() =>
			Effect.gen(function* () {
				/** The hub's watermark: the head at the last snapshot (its backup). */
				const backedUpTo = yield* Ref.make(0)
				const backupSafe = () => Effect.map(Ref.get(backedUpTo), sequencePosition)

				/** A hub on a fresh memory store (a new instance id) holding `events`. */
				const buildHub = (events: ReadonlyArray<FetchEventResponse>) =>
					Effect.gen(function* () {
						const context: HubContext = yield* Layer.build(
							Layer.fresh(layerTrusted({ backupSafe })).pipe(Layer.provideMerge(Layer.fresh(Memory.layer(registry))))
						)
						if (events.length > 0) {
							yield* Effect.flatMap(SyncInbox, (inbox) => inbox.insertReplicatedEvents(events)).pipe(
								Effect.provide(context)
							)
						}
						return context
					})

				/** Every event the hub holds, in its order, as it would serve them: the snapshot. */
				const snapshot = (context: HubContext) =>
					Effect.gen(function* () {
						const head = yield* Effect.flatMap(Sequenced, (sequenced) => sequenced.head.current)
						const server = yield* SyncServer
						// Notes before their answers: parents first, as a restore replays them.
						const pages = yield* Effect.forEach(["Noted", "Answered"], (eventTag) =>
							server.fetchByFilter({ filters: [{ eventTag, payloadPredicate: true, tracesTo: {} }], limit: 100 })
						)
						return { events: pages.flatMap((page) => page.events), head }
					}).pipe(Effect.provide(context))

				const hubs = yield* Ref.make(yield* buildHub([]))

				/** The device's hub port: the in-process hub over whichever hub context is current. */
				const hubFor = (origin: string): Layer.Layer<Hub> =>
					Layer.succeed(Hub, {
						handshake: (request) => through(origin, (hub) => hub.handshake(request)),
						submit: (chains) => through(origin, (hub) => hub.submit(chains)),
						fetchEvent: (id) => through(origin, (hub) => hub.fetchEvent(id)),
						fetchByFilter: (seeds, limit, cursor) => through(origin, (hub) => hub.fetchByFilter(seeds, limit, cursor)),
						fetchAliases: (after) => through(origin, (hub) => hub.fetchAliases(after)),
					} satisfies HubService)
				const through = <A, E>(origin: string, f: (hub: HubService) => Effect.Effect<A, E>) =>
					Effect.gen(function* () {
						const context = yield* Ref.get(hubs)
						const hub = yield* Effect.scoped(
							Layer.build(inProcess(origin).pipe(Layer.provide(Layer.succeedContext(context))))
						).pipe(Effect.map((built) => built.mapUnsafe.get(Hub.key) as HubService))
						return yield* f(hub)
					})

				const deviceContext = (origin: string) =>
					Layer.build(
						Layer.mergeAll(PushSchedulerLive(origin), hubFor(origin)).pipe(
							Layer.provideMerge(Layer.fresh(Memory.layer(registry)))
						)
					)
				const phoneA = yield* deviceContext("phone-a")
				const phoneB = yield* deviceContext("phone-b")
				const onA = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.provide(phoneA as Context.Context<R>))
				const onB = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.provide(phoneB as Context.Context<R>))
				const connect = (origin: string) => handshake(handshakeRequest(registry, origin))

				// Both devices write and sync; the hub is backed up (the snapshot).
				yield* onA(connect("phone-a"))
				yield* onB(connect("phone-b"))
				const a1 = yield* onA(note("a1"))
				const b1 = yield* onB(note("b1"))
				yield* onA(drain)
				yield* onB(drain)
				const backup = yield* snapshot(yield* Ref.get(hubs))
				expect(backup.events).toHaveLength(2)
				yield* Ref.set(backedUpTo, backup.head)

				// More syncs, above the backup: one builds on a backed-up event.
				const a2 = yield* onA(answer("a2", a1))
				const b2 = yield* onB(note("b2"))
				yield* onA(drain)
				yield* onB(drain)

				// The watermark came with the acknowledgements: what is below it may
				// go, what is above it may not (the hub could still lose it).
				const watermark = yield* onB(Effect.flatMap(SyncWatermark, (w) => w.watermark()))
				expect(Option.map(watermark, (w) => w.backupSafe)).toEqual(Option.some(sequencePosition(backup.head)))
				expect(yield* onB(refusalOf([b2]))).toEqual(["ABOVE_BACKUP_WATERMARK"])
				expect(yield* onB(Effect.flatMap(Prunable, (p) => p.deleteEvents([b1])))).toBe(1)
				expect(yield* onA(refusalOf([a2]))).toEqual(["ABOVE_BACKUP_WATERMARK"])

				// The hub is restored from the snapshot: a new store, a new instance.
				const before = yield* Effect.flatMap(SyncServer, (s) => s.watermark()).pipe(
					Effect.provide(yield* Ref.get(hubs))
				)
				yield* Ref.set(hubs, yield* buildHub(backup.events))
				const after = yield* Effect.flatMap(SyncServer, (s) => s.watermark()).pipe(Effect.provide(yield* Ref.get(hubs)))
				expect(after.storeInstance).not.toBe(before.storeInstance)
				const all = [a1, a2, b1, b2]
				expect(yield* Effect.flatMap(SyncServer, (s) => s.holdsAll([a2])).pipe(Effect.provide(yield* Ref.get(hubs)))).toBe(
					false
				)

				// The devices reconnect: each sees a new instance and offers again
				// what is above the watermark it last recorded, and only that.
				expect((yield* onA(connect("phone-a"))).reoffered).toBe(1)
				expect((yield* onB(connect("phone-b"))).reoffered).toBe(1)
				// a2 is pending again until the restored hub acknowledges it.
				expect(yield* onA(refusalOf([a2]))).toEqual(["PENDING"])
				yield* onA(drain)
				yield* onB(drain)

				// Every event is on the hub again, b1 although phone B deleted it (the backup held it).
				expect(yield* Effect.flatMap(SyncServer, (s) => s.holdsAll(all)).pipe(Effect.provide(yield* Ref.get(hubs)))).toBe(
					true
				)
				const uploaded = (stats: ReadonlyArray<{ readonly uploaded: number; readonly pending: number }>) =>
					stats.reduce((n, s) => ({ uploaded: n.uploaded + s.uploaded, pending: n.pending + s.pending }), {
						uploaded: 0,
						pending: 0,
					})
				expect(uploaded(yield* onA(Effect.flatMap(SyncStatus, (s) => s.syncProgress())))).toEqual({
					uploaded: 2,
					pending: 0,
				})
				// Reconnecting again to the same instance offers nothing.
				expect((yield* onA(connect("phone-a"))).reoffered).toBe(0)
			}).pipe(Effect.scoped)
	)
})

// ============================================================================
// #229: the export-based restore drill (BK01, operations.md §1)
// ============================================================================

/** A destination the test collects: each segment's text by its key; and a source over what it collected. */
const collectedSegments = () => {
	const segments = new Map<string, string>()
	return {
		to: { write: (key: string, text: string) => Effect.sync(() => void segments.set(key, text)) },
		from: {
			keys: Effect.sync(() => [...segments.keys()]),
			read: (key: string) => Effect.sync(() => segments.get(key) ?? ""),
		},
	}
}

/**
 * A hub on a fresh memory store whose backup-safe watermark is `backedUpTo`, and two devices whose hub port
 * reaches whichever hub context is current: what the T51 test builds, for the drill.
 */
const drillWorld = (backedUpTo: Ref.Ref<number>) =>
	Effect.gen(function* () {
		const backupSafe = () => Effect.map(Ref.get(backedUpTo), sequencePosition)
		/** An empty hub on a fresh memory store: a new instance id. */
		const emptyHub: Effect.Effect<HubContext, never, Scope.Scope> = Layer.build(
			Layer.fresh(layerTrusted({ backupSafe })).pipe(Layer.provideMerge(Layer.fresh(Memory.layer(registry))))
		)
		const hubs = yield* Ref.make(yield* emptyHub)
		const onHub = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
			Effect.flatMap(Ref.get(hubs), (context) => effect.pipe(Effect.provide(context as Context.Context<R>)))
		const through = <A, E>(origin: string, f: (hub: HubService) => Effect.Effect<A, E>) =>
			Effect.gen(function* () {
				const context = yield* Ref.get(hubs)
				const hub = yield* Effect.scoped(
					Layer.build(inProcess(origin).pipe(Layer.provide(Layer.succeedContext(context))))
				).pipe(Effect.map((built) => built.mapUnsafe.get(Hub.key) as HubService))
				return yield* f(hub)
			})
		const hubFor = (origin: string): Layer.Layer<Hub> =>
			Layer.succeed(Hub, {
				handshake: (request) => through(origin, (hub) => hub.handshake(request)),
				submit: (chains) => through(origin, (hub) => hub.submit(chains)),
				fetchEvent: (id) => through(origin, (hub) => hub.fetchEvent(id)),
				fetchByFilter: (seeds, limit, cursor) => through(origin, (hub) => hub.fetchByFilter(seeds, limit, cursor)),
				fetchAliases: (after) => through(origin, (hub) => hub.fetchAliases(after)),
			} satisfies HubService)
		const device = (origin: string) =>
			Effect.map(
				Layer.build(
					Layer.mergeAll(PushSchedulerLive(origin), hubFor(origin)).pipe(
						Layer.provideMerge(Layer.fresh(Memory.layer(registry)))
					)
				),
				(context) =>
					<A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.provide(context as Context.Context<R>))
			)
		return { emptyHub, hubs, onHub, onA: yield* device("phone-a"), onB: yield* device("phone-b") }
	})

const connect = (origin: string) => handshake(handshakeRequest(registry, origin))

const { Query, Filter } = Model.kit(registry)

/** How many notes the store holds. */
const NotesTaken = Query.make("NotesTaken", {
	description: "How many notes the store holds.",
	params: {},
	sources: () => Filter.tag("Noted"),
	fold: (f) => f.count(),
})

describe("#229: the export-based restore drill (BK01)", () => {
	it.effect.fails("#229: the restore drill: export, wipe, import; devices reconnect and every event is present", () =>
		Effect.gen(function* () {
			const backedUpTo = yield* Ref.make(0)
			const { emptyHub, hubs, onHub, onA, onB } = yield* drillWorld(backedUpTo)
			const hubWatermark = onHub(Effect.flatMap(SyncServer, (s) => s.watermark()))
			const holdsAll = (ids: ReadonlyArray<string>) => onHub(Effect.flatMap(SyncServer, (s) => s.holdsAll(ids)))

			// Both devices write and sync; the hub declares its head backup-safe.
			const first = yield* onA(connect("phone-a"))
			yield* onB(connect("phone-b"))
			const a1 = yield* onA(note("a1"))
			const b1 = yield* onB(note("b1"))
			yield* onA(drain)
			yield* onB(drain)
			const safe = yield* onHub(Effect.flatMap(Sequenced, (sequenced) => sequenced.head.current))
			yield* Ref.set(backedUpTo, safe)

			// More syncs, above the watermark each device receives with the acknowledgements.
			const a2 = yield* onA(answer("a2", a1))
			const b2 = yield* onB(note("b2"))
			yield* onA(drain)
			yield* onB(drain)
			for (const on of [onA, onB]) {
				const watermark = yield* on(Effect.flatMap(SyncWatermark, (w) => w.watermark()))
				expect(Option.map(watermark, (w) => w.backupSafe)).toEqual(Option.some(sequencePosition(safe)))
			}

			// The hub's store is exported.
			const backup = collectedSegments()
			// @ts-expect-error #229: not built yet
			const exporting: Effect.Effect<unknown, unknown> = Causalog.Export.run(yield* Ref.get(hubs), { to: backup.to })
			yield* exporting

			// Syncs after the export: the hub holds them, the export does not.
			const a3 = yield* onA(note("a3"))
			const b3 = yield* onB(answer("b3", b2))
			yield* onA(drain)
			yield* onB(drain)
			const all = [a1, a2, a3, b1, b2, b3]
			expect(yield* holdsAll(all)).toBe(true)
			const before = (yield* hubWatermark).storeInstance

			// Wiped, and the export imported into a fresh store: a new instance id.
			const restored = yield* emptyHub
			// @ts-expect-error #229: not built yet
			const importing: Effect.Effect<unknown, unknown> = Causalog.Import.run(restored, { from: backup.from })
			yield* importing
			yield* Ref.set(hubs, restored)
			const after = (yield* hubWatermark).storeInstance
			expect(after).not.toBe(before)
			expect(yield* holdsAll([a1, a2, b1, b2])).toBe(true)
			expect(yield* holdsAll([a3])).toBe(false)
			expect(yield* holdsAll([b3])).toBe(false)

			// The devices reconnect: each sees the new instance id in the handshake and offers again what is above
			// the watermark it last received (its second and third events).
			const againA = yield* onA(connect("phone-a"))
			const againB = yield* onB(connect("phone-b"))
			expect(first.response.hubInstance).toBe(before)
			expect(againA.response.hubInstance).toBe(after)
			expect(againB.response.hubInstance).toBe(after)
			expect(againA.reoffered).toBe(2)
			expect(againB.reoffered).toBe(2)
			yield* onA(drain)
			yield* onB(drain)

			// Every event the hub or either device held before is on the hub.
			expect(yield* holdsAll(all)).toBe(true)
		}).pipe(Effect.scoped)
	)

	it.effect.fails("#229: after a restore, a commit token from before it is refused", () =>
		Effect.gen(function* () {
			const store = yield* Layer.build(Layer.fresh(Memory.layer(registry)))
			const appended = yield* Effect.flatMap(EventStore, (s) =>
				s.append(DraftEventChain.create(registry).add("note", { tag: "Noted", payload: { text: "n1" }, backlinks: {} }))
			).pipe(Effect.provide(store))
			const token: Queries.CommitToken = { position: appended.position }
			// The token is good on the store that issued it.
			expect((yield* Queries.run(NotesTaken, {}, { after: token }).pipe(Effect.provide(store))).value).toBe(1)

			const backup = collectedSegments()
			// @ts-expect-error #229: not built yet
			const exporting: Effect.Effect<unknown, unknown> = Causalog.Export.run(store, { to: backup.to })
			yield* exporting
			const restored = yield* Layer.build(Layer.fresh(Memory.layer(registry)))
			// @ts-expect-error #229: not built yet
			const importing: Effect.Effect<unknown, unknown> = Causalog.Import.run(restored, { from: backup.from })
			yield* importing
			expect((yield* Queries.run(NotesTaken, {}).pipe(Effect.provide(restored))).value).toBe(1)

			// On the restored store, the token is refused before any read.
			const reads = yield* Ref.make(0)
			const reader = Context.get(restored, EventStoreReader)
			type AnyRead = (...args: ReadonlyArray<unknown>) => Effect.Effect<unknown, unknown>
			const counting = <F>(read: F): F =>
				((...args: ReadonlyArray<unknown>) =>
					Effect.andThen(Ref.update(reads, (n) => n + 1), (read as AnyRead)(...args))) as F
			const watched = Context.add(restored, EventStoreReader, {
				...reader,
				query: counting(reader.query),
				count: counting(reader.count),
				getById: counting(reader.getById),
			})
			const refused = yield* Queries.run(NotesTaken, {}, { after: token }).pipe(Effect.flip, Effect.provide(watched))
			expect(refused._tag).toBe("PositionFromAnotherInstance")
			expect(yield* Ref.get(reads)).toBe(0)
		}).pipe(Effect.scoped)
	)
})
