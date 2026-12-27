/**
 * #368 (SY-1): the sync ports, their errors and the types their signatures name come from a public entry,
 * `causalog/sync-ports`, which `@causalog/sync`'s root re-exports; `causalog/internal` no longer has them.
 *
 * The entry is loaded as `import(/* @vite-ignore *\/ specifier)` (batch 2's N5): vite resolves a literal import when
 * it transforms the file, so an entry that does not exist yet would fail the whole file, not the one test.
 */
import { RpcTest } from "effect/rpc"
import { describe, expect, it } from "@effect/vitest"
import { Context, Effect, Layer } from "effect"

import { ErrorCatalogue } from "../../../causalog/src/ErrorCatalogue.js"
import { Memory } from "../../../causalog/src/memory.js"
import { ChainErrorSchema, Hub } from "../../../causalog/src/SyncPorts.js"
import { libraryRegistry } from "../../../causalog/src/test/libraryFixture.js"
import { layer as schedulerLayer } from "../device/PushScheduler.js"
import * as PushWorker from "../device/PushWorker.js"
import { layer as rpcHandlers } from "../hub/SyncRpcServer.js"
import * as HubClient from "../protocol/HubClient.js"
import { handshakeRequest, isRetryable } from "../protocol/SyncProtocol.js"
import { EventSyncRpcs } from "../protocol/SyncRpc.js"
import { layerProtocolClient } from "../protocol/SyncRpcMiddleware.js"
import { TestAuth, testAuthClient } from "./testAuthentication.js"

import type { ErrorCatalogueEntry } from "../../../causalog/src/ErrorCatalogue.js"
import { trustedServer } from "./trustedServer.js"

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
	"AuthorMismatched",
	"ChainTooLarge",
] as const

type ValueName = (typeof VALUES)[number]

const valueOf = (module: object, name: string): unknown => (module as Record<string, unknown>)[name]

/**
 * A device's `Hub`, as `HubClient.test.ts` builds it: `HubClient.rpc` over an RPC client of a hub in process on its own
 * memory store, with the hub's authentication (`TestAuth`); the device sends `token` and speaks `version`.
 */
const rpcHub = (options: { readonly version?: number; readonly token?: string } = {}) =>
	Layer.effect(
		Hub,
		Effect.map(RpcTest.makeClient(EventSyncRpcs), (client) => HubClient.rpc(client, { origin: "phone-1" }))
	).pipe(
		Layer.provide(
			Layer.fresh(rpcHandlers).pipe(
				Layer.provideMerge(Layer.fresh(trustedServer).pipe(Layer.provideMerge(Memory.layer(libraryRegistry)))),
				Layer.provideMerge(TestAuth),
				Layer.provideMerge(testAuthClient(options.token)),
				Layer.provideMerge(layerProtocolClient(options.version))
			)
		)
	)

/** The device: its own store and push scheduler, and `hub`. */
const device = (hub: Layer.Layer<Hub>) =>
	Layer.mergeAll(schedulerLayer("device-1"), hub).pipe(Layer.provideMerge(Layer.fresh(Memory.layer(libraryRegistry))))

describe("#368: the sync ports' entry", () => {
	it("#368: the sync ports, their errors and their signature types come from causalog/sync-ports", async () => {
		const root = (await import(/* @vite-ignore */ "../index.js")) as typeof import("../index.js")
		const typedRoot: Pick<typeof import("causalog/sync-ports"), ValueName> = root
		expect.soft(VALUES.filter((name) => valueOf(typedRoot, name) === undefined), "missing from @causalog/sync").toEqual([])

		const specifier = "causalog/sync-ports"
		const entry = (await import(/* @vite-ignore */ specifier)) as typeof import("causalog/sync-ports")
		expect(VALUES.filter((name) => valueOf(entry, name) === undefined), "missing from causalog/sync-ports").toEqual([])
		for (const name of VALUES) expect(valueOf(root, name), name).toBe(valueOf(entry, name))

		// The types a port's signature names, from the entry: they type-check once the marker goes.
		type Signatures = [import("causalog/sync-ports").HandshakeRequest, import("causalog/sync-ports").EventChain, import("causalog/sync-ports").StreamSeed, import("causalog/sync-ports").HubService, import("causalog/sync-ports").QuarantinedEvent, import("causalog/sync-ports").LocalTagStats]
		const signatures: ReadonlyArray<Signatures> = []
		expect(signatures).toEqual([])
	})

	it.effect("#368: a device catches a hub's refusal by the class @causalog/sync exports", () =>
		Effect.gen(function* () {
			const root = (yield* Effect.promise(() => import(/* @vite-ignore */ "../index.js"))) as typeof import("../index.js")
			const { SyncAuthDenied, ProtocolTooOld } = root

			// A hub that refuses the device's token: the handshake fails with the class the package exports.
			const request = handshakeRequest(libraryRegistry, "phone-1")
			const denied = yield* PushWorker.handshake(request).pipe(Effect.flip, Effect.provide(device(rpcHub({ token: "token-eve" }))))
			expect(denied).toBeInstanceOf(SyncAuthDenied)
			const recovered = yield* PushWorker.handshake(request).pipe(
				Effect.as("opened"),
				Effect.catchIf(
					(error) => error instanceof SyncAuthDenied,
					() => Effect.succeed("recovered")
				),
				Effect.provide(device(rpcHub({ token: "token-eve" })))
			)
			expect(recovered).toBe("recovered")
			// drainPending reports that handshake as no answer.
			const drained = yield* PushWorker.drainPending({
				batchSize: 10,
				maxEventsPerBatch: 100,
				deadline: Number.POSITIVE_INFINITY,
				handshake: request,
			}).pipe(Effect.provide(device(rpcHub({ token: "token-eve" }))))
			expect(drained.stoppedBy).toBe("UNREACHABLE")

			// A version 7 handshake against the [8, 9] window.
			const tooOld = yield* PushWorker.handshake({ ...request, protocolVersion: 7 }).pipe(
				Effect.flip,
				Effect.provide(device(rpcHub({ version: 7 })))
			)
			expect(tooOld).toBeInstanceOf(ProtocolTooOld)
		})
	)

	it("#368: causalog/internal no longer exports the sync ports", async () => {
		const internal = Object.keys(await import("causalog/internal"))
		expect({
			ports: VALUES.filter((name) => internal.includes(name)),
			// A store-kit name that stays, so the check is not "the entry is empty".
			planAppend: internal.includes("planAppend"),
		}).toEqual({ ports: [], planAppend: true })
	})
})

describe("#494: the sync errors' names", () => {
	it("#494: the sync errors are named by the rule, each once", async () => {
		const ports = Object.keys(await import("../../../causalog/src/sync-ports.js"))
		const root = Object.keys(await import("../index.js"))
		const both = [
			"ChainRefused",
			"ChainMalformed",
			"DependencyRefused",
			"DependencyPending",
			"DeprecatedEventSubmitted",
			"ChainTooLarge",
			"BatchTooLarge",
		]
		const syncOnly = ["FetchFilterMissing", "ReplicatedEventRejected"]
		const removed = [
			"ChainValidationError",
			"PendingDependencyError",
			"SyncPersistenceError",
			"AuthorizationError",
			"PathAgreementFailed",
			"ChainTooLargeError",
			"BatchTooLargeError",
			"ReplicationIntegrityError",
		]
		expect.soft(both.filter((name) => !ports.includes(name)), "missing from causalog/sync-ports").toEqual([])
		expect.soft([...both, ...syncOnly].filter((name) => !root.includes(name)), "missing from @causalog/sync").toEqual([])
		expect.soft(removed.filter((name) => ports.includes(name)), "still in causalog/sync-ports").toEqual([])
		expect.soft(removed.filter((name) => root.includes(name)), "still in @causalog/sync").toEqual([])

		const catalogue = ErrorCatalogue as Readonly<Record<string, ErrorCatalogueEntry | undefined>>
		for (const name of ["ChainMalformed", "ChainRefused"]) {
			expect.soft(catalogue[name], name).toMatchObject({ kind: "expected", retryable: false, http: 400 })
		}
		expect.soft(catalogue["DependencyPending"], "DependencyPending").toMatchObject({ retryable: true })
		for (const name of ["BatchTooLarge", "ChainTooLarge"]) {
			expect.soft(catalogue[name], name).toMatchObject({ http: 413 })
		}
		expect.soft(removed.filter((name) => catalogue[name] !== undefined), "removed tags in ErrorCatalogue").toEqual([])

		// isRetryable reads the tag: retryable for the store's two transient failures and a dependency in flight.
		const retryable = ["StorageUnreachable", "StorageBusy", "DependencyPending"]
		const members = ChainErrorSchema.members.map((member) => (member as unknown as { readonly identifier: string }).identifier)
		expect(members).toEqual(expect.arrayContaining(retryable))
		for (const tag of members) {
			expect(isRetryable({ _tag: tag } as never), tag).toBe(retryable.includes(tag))
		}
	})
})

describe("#501: the sync services' keys", () => {
	it("#501: every service the sync entries export is keyed under causalog/", async () => {
		const entries = [await import("../index.js"), await import("../device.js"), await import("../hub.js")]
		// Each export, and each member of a namespace among them, once.
		const seen = new Set<unknown>()
		const keys: Array<string> = []
		const visit = (value: unknown, depth: number) => {
			if (value === null || (typeof value !== "object" && typeof value !== "function") || seen.has(value)) return
			seen.add(value)
			if (Context.isKey(value)) {
				keys.push(value.key)
				return
			}
			if (depth === 0 && Object.prototype.toString.call(value) === "[object Module]") {
				for (const member of Object.values(value)) visit(member, depth + 1)
			}
		}
		for (const entry of entries) for (const value of Object.values(entry)) visit(value, 0)

		expect(keys.length).toBeGreaterThanOrEqual(15)
		expect(keys.filter((key) => key.startsWith("@"))).toEqual([])
		expect(keys.filter((key) => !key.startsWith("causalog/"))).toEqual([])
	})
})
