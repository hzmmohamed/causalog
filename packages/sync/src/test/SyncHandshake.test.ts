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
	syncProtocolClient,
	SyncProtocolMiddleware,
} from "../protocol/SyncRpcMiddleware.js"
import { EventSyncHandlers, SyncHubInstance } from "../hub/SyncRpcServer.js"
import { SyncServerLive } from "../hub/SyncServer.js"
import { libraryRegistry } from "../../../causalog/src/test/libraryFixture.js"
import { TestAuth, TestAuthClient } from "./testAuthentication.js"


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

	it.effect("succeeds at version 3 with the negotiated version, the minimum, the hub instance and its clock, and no alias-map version", () =>
		Effect.gen(function* () {
			const response = yield* handshakeAt(3)
			expect(response).toMatchObject({ protocolVersion: 3, minimumVersion: 3, hubInstance: "hub-test" })
			expect(response.serverTime).toBeDefined()
			// Version 3's answer is as it was: the alias-map version is version 4's.
			expect("aliasVersion" in response).toBe(false)
		}).pipe(Effect.provide(hub(syncProtocolClient())))
	)

	it.effect("refuses version 2 with ProtocolTooOld { minimum: 3 }", () =>
		Effect.gen(function* () {
			const error = yield* handshakeAt(2).pipe(Effect.flip)
			expect(error).toBeInstanceOf(ProtocolTooOld)
			expect(error).toMatchObject({ _tag: "ProtocolTooOld", minimum: MINIMUM_PROTOCOL_VERSION })
			expect(MINIMUM_PROTOCOL_VERSION).toBe(3)
		}).pipe(Effect.provide(hub(syncProtocolClient())))
	)

	it.effect("succeeds at version 4, the current one, announcing the hub's alias-map version", () =>
		Effect.gen(function* () {
			const response = yield* handshakeAt(4)
			expect(PROTOCOL_VERSION).toBe(4)
			expect(response).toMatchObject({ protocolVersion: 4, minimumVersion: 3, aliasVersion: 0 })
		}).pipe(Effect.provide(hub(syncProtocolClient())))
	)

	it.effect("refuses version 5 with ProtocolTooNew { maximum: 4 }", () =>
		Effect.gen(function* () {
			const error = yield* handshakeAt(5).pipe(Effect.flip)
			expect(error).toBeInstanceOf(ProtocolTooNew)
			expect(error).toMatchObject({ _tag: "ProtocolTooNew", maximum: 4 })
		}).pipe(Effect.provide(hub(syncProtocolClient())))
	)

	it.effect("needs no version header: the version is in its body", () =>
		Effect.gen(function* () {
			const response = yield* handshakeAt(3)
			expect(response.protocolVersion).toBe(3)
		}).pipe(Effect.provide(hub(NoHeaderClient)))
	)
})

describe("The version header on every other RPC", () => {
	const submit = Effect.gen(function* () {
		const client = yield* RpcTest.makeClient(EventSyncRpcs)
		return yield* client.SubmitBatch({ chains: [], origin: "phone-1" })
	}).pipe(Effect.scoped)
	const fetchAliases = Effect.gen(function* () {
		const client = yield* RpcTest.makeClient(EventSyncRpcs)
		return yield* client.FetchAliases({ after: 0 })
	}).pipe(Effect.scoped)

	it.effect("answers SubmitBatch at version 3 and at version 4", () =>
		Effect.gen(function* () {
			expect((yield* submit.pipe(Effect.provide(hub(syncProtocolClient(3))))).results).toEqual([])
			expect((yield* submit.pipe(Effect.provide(hub(syncProtocolClient(4))))).results).toEqual([])
		})
	)

	it.effect("refuses SubmitBatch and FetchAliases without the header with ProtocolTooOld { minimum: 3 }", () =>
		Effect.gen(function* () {
			const error = yield* submit.pipe(Effect.flip)
			expect(error).toMatchObject({ _tag: "ProtocolTooOld", minimum: 3 })
			expect((yield* fetchAliases.pipe(Effect.flip))._tag).toBe("ProtocolTooOld")
		}).pipe(Effect.provide(hub(NoHeaderClient)))
	)

	it.effect("refuses SubmitBatch at version 2 with ProtocolTooOld, and at version 5 with ProtocolTooNew", () =>
		Effect.gen(function* () {
			expect(yield* submit.pipe(Effect.flip, Effect.provide(hub(syncProtocolClient(2))))).toMatchObject({
				_tag: "ProtocolTooOld",
				minimum: 3,
			})
			expect(yield* submit.pipe(Effect.flip, Effect.provide(hub(syncProtocolClient(5))))).toMatchObject({
				_tag: "ProtocolTooNew",
				maximum: 4,
			})
		})
	)
})
