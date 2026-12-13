/** The key-value store's layer, as `@causalog/kv` exports it (`Kv.layer`). */
import type { PersistedStorageError } from "causalog"
import type { StoreLayoutTooNew } from "causalog/store"
import type { SealedEventRegistry } from "causalog/store"
import { allSyncPorts, storeLayer } from "causalog/internal"
import type { DeviceLedger, SequencedPrunableServices, SyncInbox, SyncQueue, SyncStatus } from "causalog/internal"
import type { Layer, Scope } from "effect"
import type { KvStoreOptions } from "./Options.js"
import { make } from "./Store.js"

/**
 * The key-value store's layer over `options.store`: `EventStore`, its reader
 * and writer views, `Sequenced`, `Prunable` and the three sync ports
 * (`SyncQueue`, `SyncInbox`, `SyncStatus`) and the hub's `DeviceLedger`, all from one instance. Fails to
 * build when the backing holds a newer layout (`StoreLayoutTooNew`) or cannot
 * be read (`PersistedStorageError`).
 */
export const layer = (
	registry: SealedEventRegistry,
	options: KvStoreOptions
): Layer.Layer<
	SequencedPrunableServices | SyncQueue | SyncInbox | SyncStatus | DeviceLedger,
	PersistedStorageError | StoreLayoutTooNew
> =>
	storeLayer<
		SequencedPrunableServices | SyncQueue | SyncInbox | SyncStatus | DeviceLedger,
		PersistedStorageError | StoreLayoutTooNew,
		Scope.Scope
	>(make(registry, options), allSyncPorts)
