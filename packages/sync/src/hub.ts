/**
 * `@causalog/sync/hub`: the hub side of sync. `Sync.layerHub({ admit, receive, backupSafe })`
 * builds a hub judging its devices by the application's functions
 * (`Admission`), serving what `Receive` lets each device see, with the
 * backup-safe watermark `BackupSafe` declares; `Quarantine` lists the events admission held back and
 * accepts or rejects them; `SyncServer` admits pushed chains into the hub's store and
 * answers fetches; `SyncRpcServer` serves it as the sync RPCs
 * (`SyncRpc.EventSyncRpcs` of `@causalog/sync`).
 *
 * @module
 */
export * as Sync from "./hub/Hub.js"
export * as Admission from "./hub/Admission.js"
export * as Receive from "./hub/Receive.js"
export * as BackupSafe from "./hub/BackupSafe.js"
export * as Quarantine from "./hub/Quarantine.js"
export * as SyncServer from "./hub/SyncServer.js"
export * as SyncRpcServer from "./hub/SyncRpcServer.js"
