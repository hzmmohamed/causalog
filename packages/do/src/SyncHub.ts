/**
 * The sync hub of a Durable Object: `Sync.layerHub` (`@causalog/sync/hub`) on the object's unit store, answering
 * the sync RPCs over HTTP as `Sync.http` sends them.
 *
 * @since 0.1.0
 * @experimental
 */
import { Effect, Layer } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { RpcSerialization, RpcServer } from "effect/rpc"

import { EventStore, Registry } from "causalog"
import { SyncRpc, SyncRpcMiddleware } from "@causalog/sync"
import { Sync } from "@causalog/sync/hub"

import type { Authentication } from "causalog"
import type { Store } from "causalog/store"

/**
 * What {@link make} takes: `Sync.layerHub`'s options (`admit`, `receive`, `backupSafe`, `clockAhead`), judged the
 * same way.
 *
 * @since 0.1.0
 * @experimental
 */
export type Options<App = unknown> = Sync.HubOptions<App>

/**
 * A hub on a Durable Object, as {@link make} gives it.
 *
 * @since 0.1.0
 * @experimental
 */
export interface SyncHub {
	/**
	 * Answers one request as the sync RPCs over HTTP (NDJSON), on the unit store in context, its caller
	 * authenticated by the `Authentication` in context (a bearer token unless the provider says otherwise). It
	 * answers whatever path it is given: the object's `fetch` routes to it.
	 */
	readonly fetch: (request: Request) => Effect.Effect<Response, never, Store.Hub | Authentication.Service>
}

/** The registries a unit was checked to serve, by the registry a hub was made for. */
const checked = new WeakMap<Registry.Any, WeakSet<Registry.Any>>()

/** Whether the unit's registry is the hub's: the same object, or one with the same fingerprint. */
const serves = (hub: Registry.Any, unit: Registry.Any): boolean => {
	if (hub === unit) return true
	let known = checked.get(hub)
	if (known?.has(unit) === true) return true
	if (Registry.fingerprint(hub) !== Registry.fingerprint(unit)) return false
	known ??= new WeakSet()
	known.add(unit)
	checked.set(hub, known)
	return true
}

/**
 * The sync hub of a Durable Object: `Sync.layerHub(options)` over the object's unit store of `registry`
 * (`UnitStore.layer`), served over HTTP. Its `fetch` answers each request on the store in context, so the store is
 * built once per wake of the object and the hub per request; it keeps nothing between requests, and a device goes
 * on syncing after the object was evicted. A request on a unit of another registry is a defect.
 *
 * The hub's instance, which a device's handshake reads, is the unit's: a point-in-time restore of the object, after
 * which the deploy raises the unit's `epoch`, makes it a new instance, and each device offers again the events
 * above the backup-safe watermark. Cloudflare keeps 30 days of restore points, so `backupSafe` is
 * `BackupSafe.behind({ events })` with more than 30 days of the unit's writes: `BackupSafe.atHead` would let a device
 * delete what a restore takes away.
 *
 * **Example** (The hub of a Durable Object, in its class)
 *
 * ```ts
 * import { Effect, Layer, ManagedRuntime, Schema as S } from "effect"
 * import { Authentication, Registry } from "causalog"
 * import { UnitStore, type DurableObjectStorage } from "@causalog/do"
 * import { SyncHub } from "@causalog/do/sync"
 * import { Admission, BackupSafe, Quarantine, Receive } from "@causalog/sync/hub"
 *
 * import type { Store } from "causalog/store"
 *
 * const parcels = Registry.define({
 *   Shipping: { ParcelScanned: { payload: { ref: S.String }, oneFactPer: ["ref"], authoring: "device" } },
 *   Quarantine: Quarantine.events,
 * })
 *
 * const hub = SyncHub.make(parcels, {
 *   admit: Admission.make(parcels, { standing: () => Effect.succeed(Admission.everything) }),
 *   receive: Receive.everything,
 *   // More than Cloudflare's 30 days of restore points at this unit's rate of writes.
 *   backupSafe: BackupSafe.behind({ events: 100_000 }),
 * })
 *
 * export class ShippingHub {
 *   // Built once per wake of the object. The deploy raises UNIT_EPOCH after a point-in-time restore.
 *   readonly runtime: ManagedRuntime.ManagedRuntime<Store.Hub | Authentication.Service, UnitStore.LayerError>
 *
 *   constructor(ctx: { readonly storage: DurableObjectStorage }, env: { readonly UNIT_EPOCH?: string }) {
 *     this.runtime = ManagedRuntime.make(
 *       Layer.merge(
 *         UnitStore.layer(parcels, { storage: ctx.storage, epoch: Number(env.UNIT_EPOCH ?? "1") }),
 *         Authentication.layer(Authentication.test({ "scanner-token": { subject: "scanner-1" } }))
 *       )
 *     )
 *   }
 *
 *   // Every request the Worker routes here is a sync RPC, as a device's Sync.http sends it.
 *   fetch(request: Request): Promise<Response> {
 *     return this.runtime.runPromise(hub.fetch(request))
 *   }
 * }
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const make = <App = unknown>(registry: Registry.Any, options: Options<App>): SyncHub => {
	const served = Layer.mergeAll(
		Sync.layerHub(options),
		SyncRpcMiddleware.layerAuthentication(),
		RpcSerialization.layerNdjson
	)
	return {
		fetch: (request) =>
			Effect.gen(function* () {
				const store = yield* EventStore
				if (!serves(registry, store.registry)) {
					return yield* Effect.die(
						new Error("SyncHub.make: the unit store in context is of another registry than the hub was made for")
					)
				}
				const hub = yield* Layer.build(served)
				const answer = yield* RpcServer.toHttpEffect(SyncRpc.EventSyncRpcs).pipe(Effect.provide(hub))
				const response = yield* answer.pipe(
					Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(request))
				)
				// The body is read before the hub's scope closes: the answer of one request is whole, never a stream.
				const web = HttpServerResponse.toWeb(response)
				const body = yield* Effect.promise(() => web.arrayBuffer())
				return new Response(body, { status: web.status, statusText: web.statusText, headers: web.headers })
			}).pipe(Effect.scoped)
	}
}
