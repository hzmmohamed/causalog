/**
 * `Sync.hub`: a hub configured in one place
 * (`docs/architecture/target-api.md` §6).
 *
 * ```ts
 * const hub = Sync.hub({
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
 * (`SyncRpcMiddleware.syncAuthentication()` over the host's `Authentication`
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
 * @module
 */
import { Layer } from "effect"

import { EventSyncHandlers } from "./SyncRpcServer.js"
import { layer as serverLayer } from "./SyncServer.js"

import type { HubOptions, HubStore } from "./SyncServer.js"

/**
 * The hub: the sync RPC handlers and the `SyncServer` behind them, judging
 * its devices by `options` (see the module's comment).
 */
export const hub = <App = unknown>(options: HubOptions<App>) =>
	EventSyncHandlers.pipe(Layer.provideMerge(serverLayer(options)))

export type { HubOptions, HubStore }

export { recentRegistries, RECENTLY_SEEN_DAYS } from "./Skew.js"
export type { SeenRegistry } from "./Skew.js"
