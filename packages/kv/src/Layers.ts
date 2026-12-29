/**
 * The key-value store, as `@causalog/kv` exports it (`Kv.*`): its layer (`Kv.layer`), its backing (`Kv.Backing`)
 * and its call metrics (`Kv.Metrics`).
 *
 * @since 0.1.0
 * @experimental
 */
import type { StorageFailure, StoredRowUndecodable } from "causalog"
import type { Store, StoreLayoutTooNew } from "causalog/store"
import type { Registry } from "causalog"
import { allSyncPorts, storeLayer } from "causalog/internal"
import { Layer } from "effect"
import type { Scope } from "effect"
import { memory } from "./ListenableKeyValueStore.js"
import type { ListenableKeyValueStore } from "./ListenableKeyValueStore.js"
import { UNLABELLED, withLabel } from "./Metrics.js"
import type { KvStoreMetric, KvStoreOp } from "./Metrics.js"
import type { KvStoreOptions } from "./Options.js"
import { make } from "./Store.js"

/**
 * The backing the key-value store runs on: a synchronous, listenable map of strings. Each member may throw. To say
 * the storage cannot be reached now, or is busy, a member throws the core's `StorageUnreachable` or `StorageBusy`
 * (from `causalog`), and the event store fails with that same error, which a caller may retry; anything else a
 * member throws, the event store reports as `StorageRejected`, with the thrown value as its `cause`. An application
 * adapts its own storage to it, as any object with these members (a literal, or a class that implements it); this
 * package ships a memory one ({@link Backing.memory}) and no driver.
 *
 * @since 0.1.0
 * @experimental
 */
export interface Backing extends ListenableKeyValueStore {}

/**
 * The backings this package ships: {@link Backing.memory}.
 *
 * @since 0.1.0
 * @experimental
 */
export const Backing: {
	/**
	 * A fresh backing held in memory: a map and its listeners, with an atomic `setMany`. Two event stores opened
	 * over one instance see each other's writes, as two handles over one storage file would.
	 */
	readonly memory: () => Backing
} = { memory }

/**
 * The key-value store's call metrics, which its `onMetric` option receives ({@link Metric}): `withLabel` labels
 * the calls under it, and a call with no label and no span is labelled `UNLABELLED`.
 *
 * @since 0.1.0
 * @experimental
 */
export const Metrics = { withLabel, UNLABELLED } as const

/**
 * One measured store call, as `onMetric` receives it.
 *
 * @since 0.1.0
 * @experimental
 */
export type Metric = KvStoreMetric

/**
 * What a {@link Metric} measured.
 *
 * @since 0.1.0
 * @experimental
 */
export type MetricOp = KvStoreOp

/**
 * Why the key-value store's layer fails to build: the backing holds a newer layout (`StoreLayoutTooNew`), a
 * record it holds does not decode (`StoredRowUndecodable`, naming its key), or a call to it failed (a
 * `StorageFailure`: the backing's own `StorageUnreachable` or `StorageBusy`, or `StorageRejected` for anything
 * else it threw).
 *
 * @since 0.1.0
 * @experimental
 */
export type LayerError = StorageFailure | StoredRowUndecodable | StoreLayoutTooNew

/**
 * The key-value store's layer over `options.backing`: a device's store ({@link Store.Device}: `EventStore`, its
 * reader and writer views, `Sequenced`, `Prunable`, the alias table, the sync ports `SyncQueue`, `SyncInbox` and
 * `SyncStatus`, the hub's `DeviceLedger` and `QuarantineStore`, and the hub's backup-safe watermark,
 * `SyncWatermark`), all from one instance.
 *
 * **Example** (A store over a backing of its own)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Actor, Commands, Queries } from "causalog"
 * import { Kv } from "@causalog/kv"
 * import { BookAdded, EverLoaned, library } from "./library.js"
 *
 * // The application's storage, adapted to `Kv.Backing`; here, the memory one.
 * const Store = Kv.layer(library, { backing: Kv.Backing.memory(), prefix: "library:" })
 *
 * export const program = Effect.gen(function* () {
 *   const { bookAdded } = (yield* Commands.run(BookAdded, { title: "Middlemarch", isbn: "978-0141439549" })).ids
 *   // false: the book was added, never lent
 *   return (yield* Queries.run(EverLoaned, { book: bookAdded })).value
 * }).pipe(Actor.provide(Actor.test()), Effect.provide(Store))
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const layer = (registry: Registry.Any, options: KvStoreOptions): Layer.Layer<Store.Device, LayerError> =>
	storeLayer<Store.Device, LayerError, Scope.Scope>(make(registry, options), allSyncPorts)

/**
 * The key-value store for tests: a function from a registry to a layer that builds a new, empty store over a
 * fresh in-memory backing (`Kv.Backing.memory()`) every time it is built. `Verify.stores` and
 * `Verify.model`'s `stores` take it (`stores: [Kv.layerTest]`), and its `storeName` names it in their report.
 *
 * **Example** (The store laws on the key-value store)
 *
 * ```ts
 * import { Verify } from "@causalog/testing"
 * import { Kv } from "@causalog/kv"
 * import { Library } from "./library.js"
 *
 * // Each history runs on a fresh memory backing: nothing to provide.
 * export const report = Verify.stores(Library, [Kv.layerTest])
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const layerTest: ((registry: Registry.Any) => Layer.Layer<Store.Device, LayerError>) & { readonly storeName: "key-value" } =
	Object.assign(
		(registry: Registry.Any) => Layer.suspend(() => layer(registry, { backing: memory() })),
		{ storeName: "key-value" as const }
	)
