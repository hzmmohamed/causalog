/**
 * The in-memory store, as `causalog/memory` exports it: `Memory.layer(registry, options?)`.
 */
import type { SealedEventRegistry } from "./EventRegistry.js"
import { make } from "./EventStoreMemory.js"
import type { RetentionOptions } from "./Retention.js"
import { allSyncPorts, storeLayer } from "./StoreCapabilities.js"
import type { DeviceStoreServices } from "./StoreCapabilities.js"

/**
 * The in-memory store's layer, held with transactional (`Effect.tx`)
 * concurrency: `EventStore`, its reader and writer views, `Sequenced`,
 * `Prunable`, the three sync ports and the hub's backup-safe watermark
 * (`SyncWatermark`), all from one instance.
 */
export const layer = (registry: SealedEventRegistry, options?: RetentionOptions) =>
	storeLayer<DeviceStoreServices, never, never>(make(registry, options), allSyncPorts)
