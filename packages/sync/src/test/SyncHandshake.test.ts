/**
 * The sync handshake and the protocol window (SP01, `docs/spec/sync-protocol.md`
 * §3): a hub answers the current and the previous protocol version and refuses
 * others, in the handshake and on every other RPC through the version header.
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
	syncProtocolClient,
	SyncProtocolMiddleware,
} from "../protocol/SyncRpcMiddleware.js"
import * as Admission from "../hub/Admission.js"
import * as BackupSafe from "../hub/BackupSafe.js"
import * as Receive from "../hub/Receive.js"
import { EventSyncHandlers, SyncHubInstance } from "../hub/SyncRpcServer.js"
import { SyncServerLive, layer as hubServer } from "../hub/SyncServer.js"
import { libraryRegistry } from "../../../causalog/src/test/libraryFixture.js"
import { TestAuth, TestAuthClient } from "./testAuthentication.js"


/** A device that skipped the handshake's rules: it sends no version header. */
const NoHeaderClient = RpcMiddleware.layerClient(SyncProtocolMiddleware, ({ request, next }) => next(request))

/** A hub on a fresh memory store, called by a device whose header layer is `client`; `server` is its sync server. */
const hub = (
	client: Layer.Layer<RpcMiddleware.ForClient<SyncProtocolMiddleware>>,
	server: Layer.Layer<Layer.Success<typeof SyncServerLive>, never, Layer.Services<typeof SyncServerLive>> = SyncServerLive
) =>
	Layer.fresh(EventSyncHandlers).pipe(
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

	it.effect("succeeds at version 8 with the negotiated version, the minimum, the hub instance, its clock, alias-map version and watermark", () =>
		Effect.gen(function* () {
			const response = yield* handshakeAt(8)
			expect(response).toMatchObject({ protocolVersion: 8, minimumVersion: 8, hubInstance: "hub-test", aliasVersion: 0 })
			expect(response.serverTime).toBeDefined()
			expect(response.backupSafe).toBeDefined()
		}).pipe(Effect.provide(hub(syncProtocolClient())))
	)

	it.effect("refuses version 7 with ProtocolTooOld { minimum: 8 }", () =>
		Effect.gen(function* () {
			const error = yield* handshakeAt(7).pipe(Effect.flip)
			expect(error).toBeInstanceOf(ProtocolTooOld)
			expect(error).toMatchObject({ _tag: "ProtocolTooOld", minimum: MINIMUM_PROTOCOL_VERSION })
			expect(MINIMUM_PROTOCOL_VERSION).toBe(8)
		}).pipe(Effect.provide(hub(syncProtocolClient())))
	)

	it.effect("succeeds at version 9, the current one (the hub's chain budgets, #350)", () =>
		Effect.gen(function* () {
			const response = yield* handshakeAt(9)
			expect(PROTOCOL_VERSION).toBe(9)
			expect(response).toMatchObject({
				protocolVersion: 9,
				minimumVersion: 8,
				hubInstance: "hub-test",
				aliasVersion: 0,
				budgets: { chainEvents: 2_000, chainDepth: 64 },
			})
			expect(response.backupSafe).toBeDefined()
		}).pipe(Effect.provide(hub(syncProtocolClient())))
	)

	it.effect("refuses version 10 with ProtocolTooNew { maximum: 9 }", () =>
		Effect.gen(function* () {
			const error = yield* handshakeAt(10).pipe(Effect.flip)
			expect(error).toBeInstanceOf(ProtocolTooNew)
			expect(error).toMatchObject({ _tag: "ProtocolTooNew", maximum: 9 })
		}).pipe(Effect.provide(hub(syncProtocolClient())))
	)

	it.effect("#350: the handshake answer carries the hub's admission budgets", () =>
		Effect.gen(function* () {
			const configured = yield* handshakeAt(9).pipe(
				Effect.provide(hub(syncProtocolClient(), admitting({ chainEvents: 50, chainDepth: 8 })))
			)
			expect(configured).toMatchObject({ protocolVersion: 9, budgets: { chainEvents: 50, chainDepth: 8 } })

			// A hub given no budgets announces DR-22's defaults, with admission and without it.
			for (const server of [admitting(), SyncServerLive]) {
				const defaults = yield* handshakeAt(9).pipe(Effect.provide(hub(syncProtocolClient(), server)))
				expect(defaults).toMatchObject({ protocolVersion: 9, budgets: { chainEvents: 2_000, chainDepth: 64 } })
			}

			// Version 8's answer keeps version 8's shape.
			const previous = yield* handshakeAt(8).pipe(
				Effect.provide(hub(syncProtocolClient(), admitting({ chainEvents: 50, chainDepth: 8 })))
			)
			expect(previous.protocolVersion).toBe(8)
			expect("budgets" in previous).toBe(false)
		})
	)

	it.effect("needs no version header: the version is in its body", () =>
		Effect.gen(function* () {
			const response = yield* handshakeAt(8)
			expect(response.protocolVersion).toBe(8)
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

	it.effect("answers SubmitBatch at version 8 and at version 9, with the hub instance and its watermark", () =>
		Effect.gen(function* () {
			for (const version of [8, 9]) {
				const answer = yield* submit.pipe(Effect.provide(hub(syncProtocolClient(version))))
				expect(answer.results).toEqual([])
				expect(answer.hubInstance).toBe("hub-test")
				expect(answer.backupSafe).toBeDefined()
			}
		})
	)

	it.effect("refuses SubmitBatch and FetchAliases without the header with ProtocolTooOld { minimum: 8 }", () =>
		Effect.gen(function* () {
			const error = yield* submit.pipe(Effect.flip)
			expect(error).toMatchObject({ _tag: "ProtocolTooOld", minimum: 8 })
			expect((yield* fetchAliases.pipe(Effect.flip))._tag).toBe("ProtocolTooOld")
		}).pipe(Effect.provide(hub(NoHeaderClient)))
	)

	it.effect("refuses SubmitBatch at version 7 with ProtocolTooOld, and at version 10 with ProtocolTooNew", () =>
		Effect.gen(function* () {
			expect(yield* submit.pipe(Effect.flip, Effect.provide(hub(syncProtocolClient(7))))).toMatchObject({
				_tag: "ProtocolTooOld",
				minimum: 8,
			})
			expect(yield* submit.pipe(Effect.flip, Effect.provide(hub(syncProtocolClient(10))))).toMatchObject({
				_tag: "ProtocolTooNew",
				maximum: 9,
			})
		})
	)
})

describe("The protocol window (#366)", () => {
	const submitAt = (version: number) =>
		Effect.gen(function* () {
			const client = yield* RpcTest.makeClient(EventSyncRpcs)
			return yield* client.SubmitBatch({ chains: [], origin: "phone-1" })
		}).pipe(Effect.scoped, Effect.provide(hub(syncProtocolClient(version))))

	it.effect.fails("#366: the window is version 10 alone", () =>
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
		}).pipe(Effect.provide(hub(syncProtocolClient())))
	)
})
