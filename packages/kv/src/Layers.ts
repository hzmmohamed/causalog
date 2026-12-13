/** The key-value store's layer, as `@causalog/kv` exports it (`Kv.layer`). */
import type { PersistedStorageError } from "causalog"
import type { StoreLayoutTooNew } from "causalog/store"
import type { SealedEventRegistry } from "causalog/store"
import { storeLayer } from "causalog/internal"
import type { SequencedPrunableServices, SyncInbox } from "causalog/internal"
import type { Layer, Scope } from "effect"
import type { KvStoreOptions } from "./Options.js"
import { make } from "./Store.js"

/**
 * The key-value store's layer over `options.store`: `EventStore`, its reader
 * and writer views, `Sequenced`, `Prunable` and `SyncInbox`, all from one
 * instance. Fails to build when the backing holds a newer layout
 * (`StoreLayoutTooNew`) or cannot be read (`PersistedStorageError`).
 */
export const layer = (
	registry: SealedEventRegistry,
	options: KvStoreOptions
): Layer.Layer<SequencedPrunableServices | SyncInbox, PersistedStorageError | StoreLayoutTooNew> =>
	storeLayer<SequencedPrunableServices | SyncInbox, PersistedStorageError | StoreLayoutTooNew, Scope.Scope>(
		make(registry, options),
		{ queue: false, inbox: true, status: false }
	)
