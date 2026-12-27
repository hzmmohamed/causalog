/**
 * The 0.2 rows of the runtime benchmarks (PF02, `docs/architecture/operations.md` §4): sync throughput
 * per device and device start-up, both on the key-value store (`@causalog/kv`).
 *
 * - **Sync throughput**: a device on the key-value store (its memory backing) holding N pending events
 *   (the library fixture, in chains of 100) drains them to a local hub: a handshake, then push cycles
 *   (`PushWorker.drainPending`, the worker's default budget) until nothing is pending. The hub is the
 *   trusted hub (`Sync.layerHubTrusted`, admitting by structure, no clock check) with the sync RPC handlers, on the memory
 *   or the Postgres store; the device reaches it through `HubClient.rpc` over an in-process RPC client
 *   (`RpcTest`: no sockets, no serialisation), with the bearer middleware on both sides. Events per
 *   second = N ÷ the drain's time; seeding the device and building the hub are not timed.
 * - **Device start-up**: a key-value store over a backing already holding N events, from building the
 *   layer to the end of the first read (the latest sequence number, then the lineage query).
 */
import { RpcTest } from "effect/rpc"
import { Effect, Layer } from "effect"

import { Authentication } from "causalog"
import { Kv, ListenableKeyValueStore } from "@causalog/kv"
import { HubClient, SyncProtocol, SyncRpc, SyncRpcMiddleware } from "@causalog/sync"
import { PushScheduler, PushWorker } from "@causalog/sync/device"
import { BackupSafe, Sync, SyncServer } from "@causalog/sync/hub"

import { registry, seed } from "./fixture.ts"
import type { Place } from "./stores.ts"
import { storeLayer } from "./stores.ts"

const origin = "bench-device"
const token = "bench-token"

/** A key-value store layer over `backing`; every build is a new store instance (a start-up). */
export const kvLayer = (backing: ListenableKeyValueStore) => Kv.layer(registry, { store: backing })

/** The hub on the store at `place`, serving the sync RPCs to a device authenticated by `token`. */
const hubLayer = (place: Place) =>
	Sync.layerHubTrusted({ backupSafe: BackupSafe.atHead, clockAhead: false }).pipe(
		// `any`: the store layers differ in their error types; each provides the hub's store services
		Layer.provideMerge(storeLayer(place) as Layer.Layer<SyncServer.HubStore, any, never>),
		Layer.provideMerge(
			SyncRpcMiddleware.layerAuthentication().pipe(
				Layer.provide(Authentication.layer(Authentication.test({ [token]: { subject: origin } })))
			)
		),
		Layer.provideMerge(SyncRpcMiddleware.layerBearerClient(token)),
		Layer.provideMerge(SyncRpcMiddleware.layerProtocolClient())
	)

/** A key-value device holding `n` pending events; returns its backing (seeding is not timed). */
export const pendingDevice = async (n: number): Promise<ListenableKeyValueStore> => {
	const backing = ListenableKeyValueStore.memory()
	await Effect.runPromise(seed(n).pipe(Effect.provide(kvLayer(backing))) as Effect.Effect<unknown>)
	return backing
}

/**
 * Drains the device over `backing` to a new hub on `place`; returns the drain's time in ms.
 * Fails unless every one of the `n` events is acknowledged.
 */
export const drainToHub = (backing: ListenableKeyValueStore, place: Place, n: number): Promise<number> =>
	Effect.runPromise(
		Effect.gen(function* () {
			const client = yield* RpcTest.makeClient(SyncRpc.EventSyncRpcs)
			const device = Layer.mergeAll(
				PushScheduler.layer(origin),
				HubClient.layerRpc(client, { origin })
			).pipe(Layer.provideMerge(kvLayer(backing)))
			return yield* Effect.gen(function* () {
				const t0 = performance.now()
				const result = yield* PushWorker.drainPending({
					...PushWorker.defaultConfig,
					deadline: Number.POSITIVE_INFINITY,
					handshake: SyncProtocol.handshakeRequest(registry, origin),
				})
				const elapsed = performance.now() - t0
				if (result.stoppedBy !== "DONE" || result.acked !== n)
					return yield* Effect.die(
						new Error(`sync drain stopped by ${result.stoppedBy} after ${result.acked} of ${n} events: ${result.failure ?? ""}`)
					)
				return elapsed
			}).pipe(Effect.provide(device))
		}).pipe(Effect.scoped, Effect.provide(hubLayer(place))) as Effect.Effect<number>
	)
