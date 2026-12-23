/** The key-value store's layer, as `@causalog/kv` exports it (`Kv.layer`). */
import type { StorageFailure, StoredRowUndecodable } from "causalog"
import type { SealedEventRegistry, Store, StoreLayoutTooNew } from "causalog/store"
import { allSyncPorts, storeLayer } from "causalog/internal"
import { Layer } from "effect"
import type { Scope } from "effect"
import { ListenableKeyValueStore } from "./ListenableKeyValueStore.js"
import type { KvStoreOptions } from "./Options.js"
import { make } from "./Store.js"

/**
 * Why the key-value store's layer fails to build: the backing holds a newer layout (`StoreLayoutTooNew`), a
 * record it holds does not decode (`StoredRowUndecodable`, naming its key), or a call to it failed (a
 * `StorageFailure`: the backing's own `StorageUnreachable` or `StorageBusy`, or `StorageRejected` for anything
 * else it threw).
 */
export type LayerError = StorageFailure | StoredRowUndecodable | StoreLayoutTooNew

/**
 * The key-value store's layer over `options.store`: a device's store ({@link Store.Device}: `EventStore`, its
 * reader and writer views, `Sequenced`, `Prunable`, the alias table, the sync ports `SyncQueue`, `SyncInbox` and
 * `SyncStatus`, the hub's `DeviceLedger` and `QuarantineStore`, and the hub's backup-safe watermark,
 * `SyncWatermark`), all from one instance.
 */
export const layer = (registry: SealedEventRegistry, options: KvStoreOptions): Layer.Layer<Store.Device, LayerError> =>
	storeLayer<Store.Device, LayerError, Scope.Scope>(make(registry, options), allSyncPorts)

/**
 * The key-value store for tests: a function from a registry to a layer that builds a new, empty store over a
 * fresh in-memory backing (`ListenableKeyValueStore.memory()`) every time it is built. `Verify.stores` and
 * `Verify.model`'s `stores` take it (`stores: [Kv.layerTest]`), and its `storeName` names it in their report.
 */
export const layerTest: ((registry: SealedEventRegistry) => Layer.Layer<Store.Device, LayerError>) & { readonly storeName: "key-value" } =
	Object.assign(
		(registry: SealedEventRegistry) => Layer.suspend(() => layer(registry, { store: ListenableKeyValueStore.memory() })),
		{ storeName: "key-value" as const }
	)
