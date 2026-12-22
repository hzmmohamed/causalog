/**
 * The in-memory store, as `causalog/memory` exports it: `Memory.layer(registry, options?)`.
 */
import type { Layer } from "effect"

import type { SealedEventRegistry } from "./EventRegistry.js"
import { make } from "./EventStoreMemory.js"
import type { RetentionOptions } from "./Retention.js"
import { allSyncPorts, storeLayer } from "./StoreCapabilities.js"
import type { Store } from "./StoreCapabilities.js"

/**
 * The in-memory store's layer, held with transactional (`Effect.tx`)
 * concurrency: everything a device's store provides ({@link Store.Device}):
 * `EventStore`, its reader and writer views, `Sequenced`, `Prunable`, the sync
 * ports and the hub's backup-safe watermark (`SyncWatermark`), all from one
 * instance. It cannot fail to build and needs nothing.
 */
export const layer = (registry: SealedEventRegistry, options?: RetentionOptions): Layer.Layer<Store.Device> =>
	storeLayer<Store.Device, never, never>(make(registry, options), allSyncPorts)
