/**
 * The in-memory store, as `graph-eventstore/memory` exports it: `Memory.layer(registry, options?)`.
 */
import type { SealedEventRegistry } from "./EventRegistry.js"
import { make } from "./EventStoreMemory.js"
import type { LocalOnlyOptions } from "./LocalOnly.js"
import { allSyncPorts, storeLayer } from "./StoreCapabilities.js"
import type { SyncedStoreServices } from "./StoreCapabilities.js"

/**
 * The in-memory store's layer, held with transactional (`Effect.tx`)
 * concurrency: `EventStore`, its reader and writer views, `Sequenced`,
 * `Prunable` and the three sync ports, all from one instance.
 */
export const layer = (registry: SealedEventRegistry, options?: LocalOnlyOptions) =>
	storeLayer<SyncedStoreServices, never, never>(make(registry, options), allSyncPorts)
