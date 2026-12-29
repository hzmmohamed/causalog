/**
 * The in-memory store, as `causalog/memory` exports it: `Memory.layer(registry, options?)`.
 *
 * @since 0.1.0
 * @public
 */
import { Layer } from "effect"

import type { AnyRegistry } from "./EventRegistry.js"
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
 *
 * @since 0.1.0
 * @public
 */
export const layer = (registry: AnyRegistry, options?: RetentionOptions): Layer.Layer<Store.Device> =>
	storeLayer<Store.Device, never, never>(make(registry, options), allSyncPorts)

/**
 * The in-memory store for tests: a function from a registry to a layer that builds a new, empty store every
 * time it is built. `Verify.stores` and `Verify.model`'s `stores` take it (`stores: [Memory.layerTest]`), and
 * its `storeName` names it in their report.
 *
 * @since 0.1.0
 * @public
 */
export const layerTest: ((registry: AnyRegistry) => Layer.Layer<Store.Device>) & { readonly storeName: "memory" } =
	Object.assign((registry: AnyRegistry) => Layer.suspend(() => layer(registry)), { storeName: "memory" as const })
