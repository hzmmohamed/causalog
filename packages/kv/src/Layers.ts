/** The key-value store's layer, as `@causalog/kv` exports it (`Kv.layer`). */
import type { PersistedStorageError } from "causalog"
import type { SealedEventRegistry, Store, StoreLayoutTooNew } from "causalog/store"
import { allSyncPorts, storeLayer } from "causalog/internal"
import type { Layer, Scope } from "effect"
import type { KvStoreOptions } from "./Options.js"
import { make } from "./Store.js"

/**
 * Why the key-value store's layer fails to build: the backing holds a newer layout (`StoreLayoutTooNew`) or
 * cannot be read (`PersistedStorageError`).
 */
export type LayerError = PersistedStorageError | StoreLayoutTooNew

/**
 * The key-value store's layer over `options.store`: a device's store ({@link Store.Device}: `EventStore`, its
 * reader and writer views, `Sequenced`, `Prunable`, the alias table, the sync ports `SyncQueue`, `SyncInbox` and
 * `SyncStatus`, the hub's `DeviceLedger` and `QuarantineStore`, and the hub's backup-safe watermark,
 * `SyncWatermark`), all from one instance.
 */
export const layer = (registry: SealedEventRegistry, options: KvStoreOptions): Layer.Layer<Store.Device, LayerError> =>
	storeLayer<Store.Device, LayerError, Scope.Scope>(make(registry, options), allSyncPorts)
