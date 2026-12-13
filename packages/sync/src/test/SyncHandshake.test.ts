/**
 * The sync handshake and the protocol window (SP01, `docs/spec/sync-protocol.md`
 * §3): a hub answers the current and the previous protocol version and refuses
 * others, in the handshake and on every other RPC through the version header.
 */
import { RpcMiddleware, RpcTest } from "effect/rpc"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer } from "effect"

import { ID_FORMAT_VERSION } from "../../../causalog/src/Migrations.js"
import { Memory } from "../../../causalog/src/memory.js"
import * as Registry from "../../../causalog/src/Registry.js"
import {
	handshakeRequest,
	MINIMUM_PROTOCOL_VERSION,
	PROTOCOL_VERSION,
} from "../protocol/SyncProtocol.js"
import { ProtocolTooNew, ProtocolTooOld } from "../../../causalog/src/SyncPorts.js"
import { EventSyncRpcs } from "../protocol/SyncRpc.js"
import {
	CurrentUser,
	CurrentUserTag,
	SyncAuthMiddleware,
	syncProtocolClient,
	SyncProtocolMiddleware,
} from "../protocol/SyncRpcMiddleware.js"
import { EventSyncHandlers, SyncHubInstance } from "../hub/SyncRpcServer.js"
import { SyncServerLive } from "../hub/SyncServer.js"
import { libraryRegistry } from "../../../causalog/src/test/libraryFixture.js"

const TestAuth = Layer.succeed(SyncAuthMiddleware, (effect, _options) =>
	Effect.provideService(effect, CurrentUserTag, new CurrentUser({ sub: "test-user-id" }))
)
const TestAuthClient = RpcMiddleware.layerClient(SyncAuthMiddleware, ({ request, next }) => next(request))

/** A device that skipped the handshake's rules: it sends no version header. */
const NoHeaderClient = RpcMiddleware.layerClient(SyncProtocolMiddleware, ({ request, next }) => next(request))

/** A hub on a fresh memory store, called by a device whose header layer is `client`. */
const hub = (client: Layer.Layer<RpcMiddleware.ForClient<SyncProtocolMiddleware>>) =>
	Layer.fresh(EventSyncHandlers).pipe(
		Layer.provideMerge(Layer.fresh(SyncServerLive).pipe(Layer.provideMerge(Memory.layer(libraryRegistry)))),
		Layer.provideMerge(TestAuth),
		Layer.provideMerge(TestAuthClient),
		Layer.provideMerge(client),
		Layer.provide(Layer.succeed(SyncHubInstance, "hub-test"))
	)

const handshakeAt = (protocolVersion: number) =>
	Effect.gen(function* () {
		const client = yield* RpcTest.makeClient(EventSyncRpcs)
		return yield* client.Handshake({ ...handshakeRequest(libraryRegistry, "phone-1"), protocolVersion })
	}).pipe(Effect.scoped)

describe("Handshake", () => {
	it("carries this code's protocol version, the registry's fingerprint and revisions, and the id format", () => {
		const request = handshakeRequest(libraryRegistry, "phone-1")
		expect(request.protocolVersion).toBe(PROTOCOL_VERSION)
		expect(request.registry.fingerprint).toBe(Registry.fingerprint(libraryRegistry))
		expect(Object.keys(request.registry.revisions).sort()).toEqual(Object.keys(libraryRegistry.events).sort())
		expect(Object.values(request.registry.revisions).every((r) => r === 0)).toBe(true)
		expect(request.idFormat).toBe(ID_FORMAT_VERSION)
		expect(request.origin).toBe("phone-1")
		expect("origin" in handshakeRequest(libraryRegistry)).toBe(false)
	})

	it.effect("succeeds at version 1 with the negotiated version, the minimum, the hub instance and its clock", () =>
		Effect.gen(function* () {
			const response = yield* handshakeAt(1)
			expect(response).toMatchObject({ protocolVersion: 1, minimumVersion: 1, hubInstance: "hub-test" })
			expect(response.serverTime).toBeDefined()
		}).pipe(Effect.provide(hub(syncProtocolClient())))
	)

	it.effect("refuses version 0 with ProtocolTooOld { minimum: 1 }", () =>
		Effect.gen(function* () {
			const error = yield* handshakeAt(0).pipe(Effect.flip)
			expect(error).toBeInstanceOf(ProtocolTooOld)
			expect(error).toMatchObject({ _tag: "ProtocolTooOld", minimum: MINIMUM_PROTOCOL_VERSION })
			expect(MINIMUM_PROTOCOL_VERSION).toBe(1)
		}).pipe(Effect.provide(hub(syncProtocolClient())))
	)

	it.effect("succeeds at version 2, the current one", () =>
		Effect.gen(function* () {
			const response = yield* handshakeAt(2)
			expect(PROTOCOL_VERSION).toBe(2)
			expect(response).toMatchObject({ protocolVersion: 2, minimumVersion: 1 })
		}).pipe(Effect.provide(hub(syncProtocolClient())))
	)

	it.effect("refuses version 3 with ProtocolTooNew { maximum: 2 }", () =>
		Effect.gen(function* () {
			const error = yield* handshakeAt(3).pipe(Effect.flip)
			expect(error).toBeInstanceOf(ProtocolTooNew)
			expect(error).toMatchObject({ _tag: "ProtocolTooNew", maximum: 2 })
		}).pipe(Effect.provide(hub(syncProtocolClient())))
	)

	it.effect("needs no version header: the version is in its body", () =>
		Effect.gen(function* () {
			const response = yield* handshakeAt(1)
			expect(response.protocolVersion).toBe(1)
		}).pipe(Effect.provide(hub(NoHeaderClient)))
	)
})

describe("The version header on every other RPC", () => {
	const submit = Effect.gen(function* () {
		const client = yield* RpcTest.makeClient(EventSyncRpcs)
		return yield* client.SubmitBatch({ chains: [], deviceId: "phone-1" })
	}).pipe(Effect.scoped)
	const isProcessed = Effect.gen(function* () {
		const client = yield* RpcTest.makeClient(EventSyncRpcs)
		return yield* client.IsProcessed({ chainId: crypto.randomUUID() })
	}).pipe(Effect.scoped)

	it.effect("answers SubmitBatch at version 1 and at version 2", () =>
		Effect.gen(function* () {
			expect((yield* submit.pipe(Effect.provide(hub(syncProtocolClient(1))))).results).toEqual([])
			expect((yield* submit.pipe(Effect.provide(hub(syncProtocolClient(2))))).results).toEqual([])
		})
	)

	it.effect("refuses SubmitBatch without the header with ProtocolTooOld { minimum: 1 }", () =>
		Effect.gen(function* () {
			const error = yield* submit.pipe(Effect.flip)
			expect(error).toMatchObject({ _tag: "ProtocolTooOld", minimum: 1 })
			expect((yield* isProcessed.pipe(Effect.flip))._tag).toBe("ProtocolTooOld")
		}).pipe(Effect.provide(hub(NoHeaderClient)))
	)

	it.effect("refuses SubmitBatch at version 0 with ProtocolTooOld, and at version 3 with ProtocolTooNew", () =>
		Effect.gen(function* () {
			expect(yield* submit.pipe(Effect.flip, Effect.provide(hub(syncProtocolClient(0))))).toMatchObject({
				_tag: "ProtocolTooOld",
				minimum: 1,
			})
			expect(yield* submit.pipe(Effect.flip, Effect.provide(hub(syncProtocolClient(3))))).toMatchObject({
				_tag: "ProtocolTooNew",
				maximum: 2,
			})
		})
	)
})
