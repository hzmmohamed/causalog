/**
 * A device moves its store by export and import (BK01, `docs/architecture/operations.md` §1): the events it
 * had not yet synced stay pending through export, wipe and import, so the device on its new store uploads
 * them, and the hub ends with every event the device wrote.
 */
import { describe, expect, it } from "@effect/vitest"
import { Context, Effect, Layer, Schema as S } from "effect"

import * as Store from "../../../causalog/src/store.js"

import { DraftEventChain } from "../../../causalog/src/DraftEventChain.js"
import * as Registry from "../../../causalog/src/Registry.js"
import { EventStore } from "../../../causalog/src/EventStore.js"
import { Memory } from "../../../causalog/src/memory.js"
import { sequencePosition } from "../../../causalog/src/Position.js"
import { SyncQueue } from "../../../causalog/src/SyncPorts.js"
import { layer as schedulerLayer } from "../device/PushScheduler.js"
import { handshake, pushOnce } from "../device/PushWorker.js"
import { handshakeRequest } from "../protocol/SyncProtocol.js"
import { layerHubTrusted } from "../hub/Hub.js"
import { SyncServer } from "../hub/SyncServer.js"
import { inProcess } from "./hubInProcess.js"

const registry = Registry.define({
	Notes: {
		Noted: { payload: { text: S.String }, oneFactPer: ["text"], authoring: "device" },
	},
})

const note = (text: string) =>
	Effect.flatMap(EventStore, (store) =>
		store.append(DraftEventChain.make(registry).add("note", { tag: "Noted", payload: { text }, backlinks: {} }))
	).pipe(Effect.map((r) => String(r.ids.note)))

/** Pushes until nothing is eligible. */
const drain = Effect.gen(function* () {
	for (let i = 0; i < 10; i++) {
		const cycle = yield* pushOnce({ batchSize: 10, maxEventsPerBatch: 100 })
		if (cycle._tag === "Idle") return
		if (cycle._tag !== "Sent") return yield* Effect.die(`push stopped: ${JSON.stringify(cycle)}`)
	}
})

const pendingIds = Effect.flatMap(SyncQueue, (queue) => queue.getPendingChains("phone")).pipe(
	Effect.map((chains) => chains.flatMap((chain) => chain.events.map((event) => String(event.id))).sort())
)

describe("a device's store moved by export and import", () => {
	it.effect("its unsynced events stay pending, and the device uploads them from its new store", () =>
		Effect.gen(function* () {
			const hub = yield* Layer.build(
				Layer.fresh(layerHubTrusted({ backupSafe: () => Effect.succeed(sequencePosition(0)) })).pipe(Layer.provideMerge(Layer.fresh(Memory.layer(registry))))
			)
			const onHub = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.provide(hub as Context.Context<R>))
			/** A device on a fresh memory store, reaching the hub in process. */
			const device = Layer.build(
				Layer.mergeAll(schedulerLayer("phone"), inProcess("phone").pipe(Layer.provide(Layer.succeedContext(hub)))).pipe(
					Layer.provideMerge(Layer.fresh(Memory.layer(registry)))
				)
			)
			const old = yield* device
			const onOld = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.provide(old as Context.Context<R>))

			// One note synced, two not yet.
			yield* onOld(handshake(handshakeRequest(registry, "phone")))
			const synced = yield* onOld(note("synced"))
			yield* onOld(drain)
			const unsynced = [yield* onOld(note("first")), yield* onOld(note("second"))].sort()
			expect(yield* onOld(pendingIds)).toEqual(unsynced)
			expect(yield* onHub(Effect.flatMap(SyncServer, (s) => s.holdsAll([synced])))).toBe(true)
			expect(yield* onHub(Effect.flatMap(SyncServer, (s) => s.holdsAll(unsynced)))).toBe(false)

			// Exported, wiped (a new store), imported.
			const backup = Store.Export.toMemory()
			expect((yield* Store.Export.run(old, { to: backup.to })).pending).toBe(2)
			const moved = yield* device
			const onMoved = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.provide(moved as Context.Context<R>))
			expect(yield* Store.Import.run(moved, { from: Store.Import.fromMemory(backup.segments) })).toEqual({
				segments: 1,
				events: 3,
				pending: 2,
			})
			// The synced note was received; the two others are still to send.
			expect(yield* onMoved(pendingIds)).toEqual(unsynced)

			// The device on its new store uploads them; the hub holds every event the device wrote.
			yield* onMoved(handshake(handshakeRequest(registry, "phone")))
			yield* onMoved(drain)
			expect(yield* onMoved(pendingIds)).toEqual([])
			expect(yield* onHub(Effect.flatMap(SyncServer, (s) => s.holdsAll([synced, ...unsynced])))).toBe(true)
		}).pipe(Effect.scoped)
	)
})
