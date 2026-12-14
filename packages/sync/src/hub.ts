/**
 * `@causalog/sync/hub`: the hub side of sync. `Sync.hub({ admit, receive })`
 * builds a hub judging its devices by the application's functions
 * (`Admission`); `Quarantine` lists the events admission held back and
 * accepts or rejects them; `SyncServer` admits pushed chains into the hub's store and
 * answers fetches; `SyncRpcServer` serves it as the sync RPCs
 * (`SyncRpc.EventSyncRpcs` of `@causalog/sync`).
 *
 * @module
 */
export * as Sync from "./hub/Hub.js"
export * as Admission from "./hub/Admission.js"
export * as Quarantine from "./hub/Quarantine.js"
export * as SyncServer from "./hub/SyncServer.js"
export * as SyncRpcServer from "./hub/SyncRpcServer.js"
