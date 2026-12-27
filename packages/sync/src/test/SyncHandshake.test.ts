/**
 * The sync handshake and the protocol window (SP01, `docs/spec/sync-protocol.md`
 * §3): a hub answers the versions of its window and refuses others, in the
 * handshake and on every other RPC through the version header. Version 10's
 * window is version 10 alone (DR-21's one exception).
 */
import { RpcMiddleware, RpcTest } from "effect/rpc"
import { describe, expect, it } from "@effect/vitest"
import { Actor } from "causalog"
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
	layerProtocolClient,
	SyncProtocolMiddleware,
} from "../protocol/SyncRpcMiddleware.js"
import * as Admission from "../hub/Admission.js"
import * as BackupSafe from "../hub/BackupSafe.js"
import * as Receive from "../hub/Receive.js"
import { layer as rpcHandlers, SyncHubInstance } from "../hub/SyncRpcServer.js"
import { layer as hubServer } from "../hub/SyncServer.js"
import { libraryRegistry } from "../../../causalog/src/test/libraryFixture.js"
import { trustedServer } from "./trustedServer.js"
import { TestAuth, TestAuthClient } from "./testAuthentication.js"


/** A device that skipped the handshake's rules: it sends no version header. */
const NoHeaderClient = RpcMiddleware.layerClient(SyncProtocolMiddleware, ({ request, next }) => next(request))

/** A hub on a fresh memory store, called by a device whose header layer is `client`; `server` is its sync server. */
const hub = (
	client: Layer.Layer<RpcMiddleware.ForClient<SyncProtocolMiddleware>>,
	server: Layer.Layer<Layer.Success<typeof trustedServer>, never, Layer.Services<typeof trustedServer>> = trustedServer
) =>
	Layer.fresh(rpcHandlers).pipe(
		Layer.provideMerge(Layer.fresh(server).pipe(Layer.provideMerge(Memory.layer(libraryRegistry)))),
		Layer.provideMerge(TestAuth),
		Layer.provideMerge(TestAuthClient),
		Layer.provideMerge(client),
		Layer.provide(Layer.succeed(SyncHubInstance, "hub-test"))
	)

/** A sync server whose admission is configured with `budgets` (none: DR-22's defaults). */
const admitting = (budgets?: Partial<Admission.Budgets>) =>
	hubServer({
		admit: Admission.make(libraryRegistry, {
			standing: () => Effect.succeed(Admission.everything),
			...(budgets === undefined ? {} : { budgets }),
		}),
		receive: Receive.everything,
		backupSafe: BackupSafe.atHead,
	})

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

	it.effect("succeeds at version 10 with the negotiated version, the minimum, the hub instance, its clock, alias-map version, watermark and chain budgets", () =>
		Effect.gen(function* () {
			const response = yield* handshakeAt(PROTOCOL_VERSION)
			expect(response).toMatchObject({
				protocolVersion: 10,
				minimumVersion: MINIMUM_PROTOCOL_VERSION,
				hubInstance: "hub-test",
				aliasVersion: 0,
				budgets: { chainEvents: 2_000, chainDepth: 64 },
			})
			expect(response.serverTime).toBeDefined()
			expect(response.backupSafe).toBeDefined()
		}).pipe(Effect.provide(hub(layerProtocolClient())))
	)

	it.effect("#350: the handshake answer carries the hub's admission budgets", () =>
		Effect.gen(function* () {
			const configured = yield* handshakeAt(10).pipe(
				Effect.provide(hub(layerProtocolClient(), admitting({ chainEvents: 50, chainDepth: 8 })))
			)
			expect(configured).toMatchObject({ protocolVersion: 10, budgets: { chainEvents: 50, chainDepth: 8 } })

			// A hub given no budgets announces DR-22's defaults, with admission and without it.
			for (const server of [admitting(), trustedServer]) {
				const defaults = yield* handshakeAt(10).pipe(Effect.provide(hub(layerProtocolClient(), server)))
				expect(defaults).toMatchObject({ protocolVersion: 10, budgets: { chainEvents: 2_000, chainDepth: 64 } })
			}
		})
	)

	it.effect("needs no version header: the version is in its body", () =>
		Effect.gen(function* () {
			const response = yield* handshakeAt(10)
			expect(response.protocolVersion).toBe(10)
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

	it.effect("answers SubmitBatch at version 10, with the hub instance and its watermark", () =>
		Effect.gen(function* () {
			const answer = yield* submit.pipe(Effect.provide(hub(layerProtocolClient(10))))
			expect(answer.results).toEqual([])
			expect(answer.hubInstance).toBe("hub-test")
			expect(answer.backupSafe).toBeDefined()
		})
	)

	it.effect("refuses SubmitBatch and FetchAliases without the header with ProtocolTooOld { minimum: 10 }", () =>
		Effect.gen(function* () {
			const error = yield* submit.pipe(Effect.flip)
			expect(error).toMatchObject({ _tag: "ProtocolTooOld", minimum: 10 })
			expect((yield* fetchAliases.pipe(Effect.flip))._tag).toBe("ProtocolTooOld")
		}).pipe(Effect.provide(hub(NoHeaderClient)))
	)

	it.effect("refuses SubmitBatch at version 9 with ProtocolTooOld, and at version 11 with ProtocolTooNew", () =>
		Effect.gen(function* () {
			expect(yield* submit.pipe(Effect.flip, Effect.provide(hub(layerProtocolClient(9))))).toMatchObject({
				_tag: "ProtocolTooOld",
				minimum: 10,
			})
			expect(yield* submit.pipe(Effect.flip, Effect.provide(hub(layerProtocolClient(11))))).toMatchObject({
				_tag: "ProtocolTooNew",
				maximum: 10,
			})
		})
	)
})

describe("The protocol window (#366)", () => {
	const submitAt = (version: number) =>
		Effect.gen(function* () {
			const client = yield* RpcTest.makeClient(EventSyncRpcs)
			return yield* client.SubmitBatch({ chains: [], origin: "phone-1" })
		}).pipe(Effect.scoped, Effect.provide(hub(layerProtocolClient(version))))

	it.effect("#366: the window is version 10 alone", () =>
		Effect.gen(function* () {
			expect([PROTOCOL_VERSION, MINIMUM_PROTOCOL_VERSION]).toEqual([10, 10])

			const response = yield* handshakeAt(10)
			expect(response).toMatchObject({ protocolVersion: 10, minimumVersion: 10 })

			const tooOld = yield* handshakeAt(9).pipe(Effect.flip)
			expect(tooOld).toBeInstanceOf(ProtocolTooOld)
			expect(tooOld).toMatchObject({ _tag: "ProtocolTooOld", minimum: 10 })

			const tooNew = yield* handshakeAt(11).pipe(Effect.flip)
			expect(tooNew).toBeInstanceOf(ProtocolTooNew)
			expect(tooNew).toMatchObject({ _tag: "ProtocolTooNew", maximum: 10 })

			expect(yield* submitAt(9).pipe(Effect.flip)).toMatchObject({ _tag: "ProtocolTooOld", minimum: 10 })
		}).pipe(Effect.provide(hub(layerProtocolClient())))
	)
})
