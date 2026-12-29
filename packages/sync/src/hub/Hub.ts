/**
 * `Sync.layerHub`: a hub configured in one place
 * (`docs/architecture/target-api.md` §6).
 *
 * ```ts
 * const hub = Sync.layerHub({
 *   admit: Admission.make(registry, {
 *     relations: { assignedCourier: (actor, assignment, asOf) => … },
 *     standing: (actor, asOf) => …,
 *   }),
 *   receive: Receive.where((actor, node) => …), // or `Receive.everything`
 *   backupSafe: BackupSafe.behind({ events: 10_000 }), // or `BackupSafe.atHead` for a store with no backups
 * })
 * ```
 *
 * The actor is the library's `Actor` the authentication middleware provides
 * (`SyncRpcMiddleware.layerAuthentication()` over the host's `Authentication`
 * provider), with the application's type `App` as its `app`.
 * The layer serves the sync RPCs (`SyncRpc.EventSyncRpcs`) over the hub's
 * store, which provides `EventStore`, `Sequenced`, `SyncInbox` and the
 * `DeviceLedger` (every store layer with `SyncInbox` does).
 *
 * The hub records the registry each device presents in its handshake at the
 * device's next acknowledged sync, only ever forward, and judges deprecated
 * tags by it; {@link recentRegistries} lists what it recorded for the
 * devices seen recently, for `Deployment.check`'s `devices` check.
 *
 * A trusted hub, one that judges no caller (its devices are the host's own,
 * or a test's), is {@link layerHubTrusted}: it admits by structure only and
 * serves every event to every caller, and still says its backup-safe
 * watermark:
 *
 * ```ts
 * const hub = Sync.layerHubTrusted({ backupSafe: BackupSafe.behind({ events: 10_000 }) })
 * ```
 *
 * @module
 *
 * @since 0.1.0
 * @experimental
 */
import { Layer } from "effect"

import { layer as handlersLayer } from "./SyncRpcServer.js"
import { layer as serverLayer, make as makeServer, SyncServer } from "./SyncServer.js"

import type { HubOptions, HubStore, TrustedHubOptions } from "./SyncServer.js"

/**
 * The hub: the sync RPC handlers and the `SyncServer` behind them, judging
 * its devices by `options` (see the module's comment).
 *
 * @since 0.1.0
 * @experimental
 */
export const layerHub = <App = unknown>(options: HubOptions<App>) =>
	handlersLayer.pipe(Layer.provideMerge(serverLayer(options)))

/**
 * A trusted hub: the sync RPC handlers and the `SyncServer` behind them,
 * admitting by structure only and serving every event to every caller. It
 * declares its backup-safe watermark by `options.backupSafe` (required: no
 * hub declares its head without saying so), and checks claimed times
 * against its clock as {@link layerHub} does (`clockAhead`, 5 minutes unless
 * given; `false` for none).
 *
 * @since 0.1.0
 * @experimental
 */
export const layerHubTrusted = (options: TrustedHubOptions) =>
	handlersLayer.pipe(Layer.provideMerge(Layer.effect(SyncServer, makeServer(options))))

export type { HubOptions, HubStore, TrustedHubOptions }

export { recentRegistries, RECENTLY_SEEN_DAYS } from "./Skew.js"
export type { SeenRegistry } from "./Skew.js"
