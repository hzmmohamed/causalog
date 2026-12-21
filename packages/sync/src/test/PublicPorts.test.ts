/**
 * #368 (SY-1): the sync ports, their errors and the types their signatures name come from a public entry,
 * `causalog/sync-ports`, which `@causalog/sync`'s root re-exports; `causalog/internal` no longer has them.
 *
 * The entry is loaded as `import(/* @vite-ignore *\/ specifier)` (batch 2's N5): vite resolves a literal import when
 * it transforms the file, so an entry that does not exist yet would fail the whole file, not the one test.
 */
import { RpcTest } from "effect/rpc"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer } from "effect"

import { Memory } from "../../../causalog/src/memory.js"
import { Hub } from "../../../causalog/src/SyncPorts.js"
import { libraryRegistry } from "../../../causalog/src/test/libraryFixture.js"
import { PushSchedulerLive } from "../device/PushScheduler.js"
import * as SyncClient from "../device/SyncClient.js"
import { EventSyncHandlers } from "../hub/SyncRpcServer.js"
import { SyncServerLive } from "../hub/SyncServer.js"
import * as SyncHub from "../protocol/SyncHub.js"
import { handshakeRequest } from "../protocol/SyncProtocol.js"
import { EventSyncRpcs } from "../protocol/SyncRpc.js"
import { syncProtocolClient } from "../protocol/SyncRpcMiddleware.js"
import { TestAuth, testAuthClient } from "./testAuthentication.js"

/** The fourteen values: the ports, and the errors a device catches. */
const VALUES = [
	"Hub",
	"SyncQueue",
	"SyncInbox",
	"SyncStatus",
	"SyncWatermark",
	"DeviceLedger",
	"QuarantineStore",
	"SyncAuthDenied",
	"ProtocolTooOld",
	"ProtocolTooNew",
	"HubUnreachable",
	"AuthoringClassRefused",
	"AuthorMismatch",
	"ChainTooLargeError",
] as const

type ValueName = (typeof VALUES)[number]

const valueOf = (module: object, name: string): unknown => (module as Record<string, unknown>)[name]

/**
 * A device's `Hub`, as `SyncHub.test.ts` builds it: `SyncHub.rpc` over an RPC client of a hub in process on its own
 * memory store, with the hub's authentication (`TestAuth`); the device sends `token` and speaks `version`.
 */
const rpcHub = (options: { readonly version?: number; readonly token?: string } = {}) =>
	Layer.effect(
		Hub,
		Effect.map(RpcTest.makeClient(EventSyncRpcs), (client) => SyncHub.rpc(client, { origin: "phone-1" }))
	).pipe(
		Layer.provide(
			Layer.fresh(EventSyncHandlers).pipe(
				Layer.provideMerge(Layer.fresh(SyncServerLive).pipe(Layer.provideMerge(Memory.layer(libraryRegistry)))),
				Layer.provideMerge(TestAuth),
				Layer.provideMerge(testAuthClient(options.token)),
				Layer.provideMerge(syncProtocolClient(options.version))
			)
		)
	)

/** The device: its own store and push scheduler, and `hub`. */
const device = (hub: Layer.Layer<Hub>) =>
	Layer.mergeAll(PushSchedulerLive("device-1"), hub).pipe(Layer.provideMerge(Layer.fresh(Memory.layer(libraryRegistry))))

describe("#368: the sync ports' entry", () => {
	it.fails("#368: the sync ports, their errors and their signature types come from causalog/sync-ports", async () => {
		const root = (await import(/* @vite-ignore */ "../index.js")) as typeof import("../index.js")
		// @ts-expect-error #368: not built yet
		const typedRoot: Pick<typeof import("causalog/sync-ports"), ValueName> = root
		expect.soft(VALUES.filter((name) => valueOf(typedRoot, name) === undefined), "missing from @causalog/sync").toEqual([])

		const specifier = "causalog/sync-ports"
		// @ts-expect-error #368: not built yet
		const entry = (await import(/* @vite-ignore */ specifier)) as typeof import("causalog/sync-ports")
		expect(VALUES.filter((name) => valueOf(entry, name) === undefined), "missing from causalog/sync-ports").toEqual([])
		for (const name of VALUES) expect(valueOf(root, name), name).toBe(valueOf(entry, name))

		// The types a port's signature names, from the entry: they type-check once the marker goes.
		// @ts-expect-error #368: not built yet
		type Signatures = [import("causalog/sync-ports").HandshakeRequest, import("causalog/sync-ports").EventChain, import("causalog/sync-ports").StreamSeed, import("causalog/sync-ports").HubService, import("causalog/sync-ports").QuarantinedEvent, import("causalog/sync-ports").LocalTagStats]
		const signatures: ReadonlyArray<Signatures> = []
		expect(signatures).toEqual([])
	})

	it.effect.fails("#368: a device catches a hub's refusal by the class @causalog/sync exports", () =>
		Effect.gen(function* () {
			const root = (yield* Effect.promise(() => import(/* @vite-ignore */ "../index.js"))) as typeof import("../index.js")
			// @ts-expect-error #368: not built yet
			const { SyncAuthDenied, ProtocolTooOld } = root

			// A hub that refuses the device's token: the handshake fails with the class the package exports.
			const request = handshakeRequest(libraryRegistry, "phone-1")
			const denied = yield* SyncClient.handshake(request).pipe(Effect.flip, Effect.provide(device(rpcHub({ token: "token-eve" }))))
			expect(denied).toBeInstanceOf(SyncAuthDenied)
			const recovered = yield* SyncClient.handshake(request).pipe(
				Effect.as("opened"),
				Effect.catchIf(
					(error) => error instanceof SyncAuthDenied,
					() => Effect.succeed("recovered")
				),
				Effect.provide(device(rpcHub({ token: "token-eve" })))
			)
			expect(recovered).toBe("recovered")
			// drainPending reports that handshake as no answer.
			const drained = yield* SyncClient.drainPending({
				batchSize: 10,
				maxEventsPerBatch: 100,
				deadline: Number.POSITIVE_INFINITY,
				handshake: request,
			}).pipe(Effect.provide(device(rpcHub({ token: "token-eve" }))))
			expect(drained.stoppedBy).toBe("UNREACHABLE")

			// A version 7 handshake against the [8, 9] window.
			const tooOld = yield* SyncClient.handshake({ ...request, protocolVersion: 7 }).pipe(
				Effect.flip,
				Effect.provide(device(rpcHub({ version: 7 })))
			)
			expect(tooOld).toBeInstanceOf(ProtocolTooOld)
		})
	)

	it.fails("#368: causalog/internal no longer exports the sync ports", async () => {
		const internal = Object.keys(await import("causalog/internal"))
		expect({
			ports: VALUES.filter((name) => internal.includes(name)),
			// A store-kit name that stays, so the check is not "the entry is empty".
			planAppend: internal.includes("planAppend"),
		}).toEqual({ ports: [], planAppend: true })
	})
})
