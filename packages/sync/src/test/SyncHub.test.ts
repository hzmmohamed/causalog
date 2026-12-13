/**
 * The `Hub` port over the sync RPCs (`SyncHub.rpc`, PR128): a device pushes,
 * fetches and handshakes through it against a hub on another store, and the
 * hub's typed refusals reach the device as such.
 */
import { RpcMiddleware, RpcTest } from "effect/rpc"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer } from "effect"

import { DraftEventChain } from "../../../causalog/src/DraftEventChain.js"
import { EventStore } from "../../../causalog/src/EventStore.js"
import { Memory } from "../../../causalog/src/memory.js"
import { PushSchedulerLive } from "../device/PushScheduler.js"
import { pushOnce } from "../device/SyncClient.js"
import * as SyncHub from "../protocol/SyncHub.js"
import { Hub, SyncAuthDenied } from "../../../causalog/src/SyncPorts.js"
import { handshakeRequest } from "../protocol/SyncProtocol.js"
import { EventSyncRpcs } from "../protocol/SyncRpc.js"
import { CurrentUser, CurrentUserTag, SyncAuthMiddleware, syncProtocolClient } from "../protocol/SyncRpcMiddleware.js"
import { EventSyncHandlers } from "../hub/SyncRpcServer.js"
import { SyncServerLive } from "../hub/SyncServer.js"
import { libraryRegistry, MARY } from "../../../causalog/src/test/libraryFixture.js"
import { pendingEvents } from "../../../causalog/src/test/pendingEvents.js"

const signedIn = Layer.succeed(SyncAuthMiddleware, (effect, _options) =>
	Effect.provideService(effect, CurrentUserTag, new CurrentUser({ sub: "test-user-id" }))
)
const denied = Layer.succeed(SyncAuthMiddleware, () => Effect.fail(new SyncAuthDenied()))
const authClient = RpcMiddleware.layerClient(SyncAuthMiddleware, ({ request, next }) => next(request))

/**
 * A device's `Hub`: `SyncHub.rpc` over an RPC client of a hub on its own memory
 * store, the client speaking `version` (this code's by default).
 */
const rpcHub = (options: { readonly version?: number; readonly auth?: typeof signedIn } = {}) =>
	Layer.effect(
		Hub,
		Effect.map(RpcTest.makeClient(EventSyncRpcs), (client) => SyncHub.rpc(client, { deviceId: "phone-1" }))
	).pipe(
		Layer.provide(
			Layer.fresh(EventSyncHandlers).pipe(
				Layer.provideMerge(Layer.fresh(SyncServerLive).pipe(Layer.provideMerge(Memory.layer(libraryRegistry)))),
				Layer.provideMerge(options.auth ?? signedIn),
				Layer.provideMerge(authClient),
				Layer.provideMerge(syncProtocolClient(options.version))
			)
		)
	)

/** The device: its own store and push scheduler, and `hub`. */
const device = (hub: Layer.Layer<Hub>) =>
	Layer.mergeAll(PushSchedulerLive("device-1"), hub).pipe(Layer.provideMerge(Layer.fresh(Memory.layer(libraryRegistry))))

const registerMary = Effect.flatMap(EventStore, (store) =>
	store.append(
		DraftEventChain.create(libraryRegistry).add("member", { tag: "MemberRegistered", payload: MARY, backlinks: {} })
	)
)

describe("SyncHub.rpc", () => {
	it.effect("handshakes at this code's protocol version", () =>
		Effect.gen(function* () {
			const hub = yield* Hub
			const response = yield* hub.handshake(handshakeRequest(libraryRegistry, "phone-1"))
			expect(response).toMatchObject({ protocolVersion: 2, minimumVersion: 1 })
		}).pipe(Effect.provide(rpcHub()))
	)

	it.effect("pushes a device's events, which the hub then serves by id and by filter", () =>
		Effect.gen(function* () {
			yield* registerMary
			const [mary] = yield* pendingEvents

			const cycle = yield* pushOnce({ batchSize: 10, maxEventsPerBatch: 100 })
			expect(cycle).toMatchObject({ _tag: "Sent", acked: 1, rejectedChains: 0 })
			expect(yield* pendingEvents).toHaveLength(0)

			const hub = yield* Hub
			const fetched = yield* hub.fetchEvent(String(mary!.id))
			expect(fetched).toMatchObject({ id: mary!.id, tag: "MemberRegistered", payload: MARY })

			const page = yield* hub.fetchByFilter(
				[{ eventTag: "MemberRegistered", payloadPredicate: true, tracesTo: {} }],
				10
			)
			expect(page.events.map((e) => e.id)).toEqual([mary!.id])
			expect(page.totalCount).toBe(1)
			expect(page.ancestorIds).toEqual([])
		}).pipe(Effect.provide(device(rpcHub())))
	)

	it.effect("keeps the hub's typed refusals: an unknown event is EventNotFoundInRemoteError", () =>
		Effect.gen(function* () {
			const hub = yield* Hub
			const unknown = "b" + "a".repeat(55)
			const error = yield* hub.fetchEvent(unknown).pipe(Effect.flip)
			expect(error).toMatchObject({ _tag: "EventNotFoundInRemoteError", eventId: unknown })
		}).pipe(Effect.provide(rpcHub()))
	)

	it.effect("keeps SyncAuthDenied on a fetch; a refused push is no answer, counted against nothing", () =>
		Effect.gen(function* () {
			const hub = yield* Hub
			const error = yield* hub
				.fetchByFilter([{ eventTag: "MemberRegistered", payloadPredicate: true, tracesTo: {} }], 10)
				.pipe(Effect.flip)
			expect(error).toBeInstanceOf(SyncAuthDenied)

			yield* registerMary
			const cycle = yield* pushOnce({ batchSize: 10, maxEventsPerBatch: 100 })
			expect(cycle._tag).toBe("Unreachable")
			expect(yield* pendingEvents).toHaveLength(1)
		}).pipe(Effect.provide(device(rpcHub({ auth: denied }))))
	)

	it.effect("refuses a version 1 answer to a push as no answer", () =>
		Effect.gen(function* () {
			yield* registerMary
			const cycle = yield* pushOnce({ batchSize: 10, maxEventsPerBatch: 100 })
			expect(cycle._tag).toBe("Unreachable")
			expect(cycle._tag === "Unreachable" && cycle.message).toContain("the hub answered in version 1's shape")
			expect(yield* pendingEvents).toHaveLength(1)
		}).pipe(Effect.provide(device(rpcHub({ version: 1 }))))
	)
})
