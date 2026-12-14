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

	it.effect("succeeds at version 4 with the negotiated version, the minimum, the hub instance, its clock and alias-map version, and no watermark", () =>
		Effect.gen(function* () {
			const response = yield* handshakeAt(4)
			expect(response).toMatchObject({ protocolVersion: 4, minimumVersion: 4, hubInstance: "hub-test", aliasVersion: 0 })
			expect(response.serverTime).toBeDefined()
			// Version 4's answer is as it was: the watermark is version 5's.
			expect("backupSafe" in response).toBe(false)
		}).pipe(Effect.provide(hub(syncProtocolClient())))
	)

	it.effect("refuses version 3 with ProtocolTooOld { minimum: 4 }", () =>
		Effect.gen(function* () {
			const error = yield* handshakeAt(3).pipe(Effect.flip)
			expect(error).toBeInstanceOf(ProtocolTooOld)
			expect(error).toMatchObject({ _tag: "ProtocolTooOld", minimum: MINIMUM_PROTOCOL_VERSION })
			expect(MINIMUM_PROTOCOL_VERSION).toBe(4)
		}).pipe(Effect.provide(hub(syncProtocolClient())))
	)

	it.effect("succeeds at version 5, the current one, with the alias-map version and the backup-safe watermark (T51)", () =>
		Effect.gen(function* () {
			const response = yield* handshakeAt(5)
			expect(PROTOCOL_VERSION).toBe(5)
			expect(response).toMatchObject({ protocolVersion: 5, minimumVersion: 4, hubInstance: "hub-test", aliasVersion: 0 })
			expect(response.backupSafe).toBeDefined()
		}).pipe(Effect.provide(hub(syncProtocolClient())))
	)

	it.effect("refuses version 6 with ProtocolTooNew { maximum: 5 }", () =>
		Effect.gen(function* () {
			const error = yield* handshakeAt(6).pipe(Effect.flip)
			expect(error).toBeInstanceOf(ProtocolTooNew)
			expect(error).toMatchObject({ _tag: "ProtocolTooNew", maximum: 5 })
		}).pipe(Effect.provide(hub(syncProtocolClient())))
	)

	it.effect("needs no version header: the version is in its body", () =>
		Effect.gen(function* () {
			const response = yield* handshakeAt(4)
			expect(response.protocolVersion).toBe(4)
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

	it.effect("answers SubmitBatch at version 4 (no watermark) and at version 5 (the hub instance and its watermark)", () =>
		Effect.gen(function* () {
			const v4 = yield* submit.pipe(Effect.provide(hub(syncProtocolClient(4))))
			expect(v4.results).toEqual([])
			expect(v4.hubInstance).toBeUndefined()
			expect(v4.backupSafe).toBeUndefined()
			const v5 = yield* submit.pipe(Effect.provide(hub(syncProtocolClient(5))))
			expect(v5.results).toEqual([])
			expect(v5.hubInstance).toBe("hub-test")
			expect(v5.backupSafe).toBeDefined()
		})
	)

	it.effect("refuses SubmitBatch and FetchAliases without the header with ProtocolTooOld { minimum: 4 }", () =>
		Effect.gen(function* () {
			const error = yield* submit.pipe(Effect.flip)
			expect(error).toMatchObject({ _tag: "ProtocolTooOld", minimum: 4 })
			expect((yield* fetchAliases.pipe(Effect.flip))._tag).toBe("ProtocolTooOld")
		}).pipe(Effect.provide(hub(NoHeaderClient)))
	)

	it.effect("refuses SubmitBatch at version 3 with ProtocolTooOld, and at version 6 with ProtocolTooNew", () =>
		Effect.gen(function* () {
			expect(yield* submit.pipe(Effect.flip, Effect.provide(hub(syncProtocolClient(3))))).toMatchObject({
				_tag: "ProtocolTooOld",
				minimum: 4,
			})
			expect(yield* submit.pipe(Effect.flip, Effect.provide(hub(syncProtocolClient(6))))).toMatchObject({
				_tag: "ProtocolTooNew",
				maximum: 5,
			})
		})
	)
})
