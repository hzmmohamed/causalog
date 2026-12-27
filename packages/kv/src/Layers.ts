/**
 * The key-value store, as `@causalog/kv` exports it (`Kv.*`): its layer (`Kv.layer`), its backing (`Kv.Backing`)
 * and its call metrics (`Kv.Metrics`).
 */
import type { StorageFailure, StoredRowUndecodable } from "causalog"
import type { SealedEventRegistry, Store, StoreLayoutTooNew } from "causalog/store"
import { allSyncPorts, storeLayer } from "causalog/internal"
import { Layer } from "effect"
import type { Scope } from "effect"
import { memory } from "./ListenableKeyValueStore.js"
import type { KeyValueEntry, ListenableKeyValueStore, StopListening } from "./ListenableKeyValueStore.js"
import { UNLABELLED, withLabel } from "./Metrics.js"
import type { KvStoreMetric, KvStoreOp } from "./Metrics.js"
import type { KvStoreOptions } from "./Options.js"
import { make } from "./Store.js"

/**
 * The backing the key-value store runs on: a synchronous, listenable map of strings. Each member may throw. To say
 * the storage cannot be reached now, or is busy, a member throws the core's `StorageUnreachable` or `StorageBusy`
 * (from `causalog`), and the event store fails with that same error, which a caller may retry; anything else a
 * member throws, the event store reports as `StorageRejected`, with the thrown value as its `cause`. An application
 * adapts its own storage to it, as any object with these members; this package ships a memory one
 * ({@link Backing.memory}) and no driver.
 */
export abstract class Backing implements ListenableKeyValueStore {
	/** The value of `key`, or `undefined` when it has none. */
	abstract readonly get: (key: string) => string | undefined
	abstract readonly set: (key: string, value: string) => void
	/**
	 * Writes every entry, all or none: when it throws, none of them is written. Optional: without it the store
	 * writes a chain's events one by one, parents first, so a failure midway leaves a valid prefix of the chain
	 * (every written event's parents are written) and the append fails.
	 */
	abstract readonly setMany?: (entries: ReadonlyArray<KeyValueEntry>) => void
	/** Removes `key`; whether it had a value. */
	abstract readonly delete: (key: string) => boolean
	/** Every key that starts with `prefix`, in any order. */
	abstract readonly keys: (prefix: string) => ReadonlyArray<string>
	/**
	 * Calls `listener` with each key that is set or deleted afterwards, by this handle or by any other over the
	 * same storage, until stopped.
	 */
	abstract readonly listen: (listener: (key: string) => void) => StopListening
	/**
	 * A fresh backing held in memory: a map and its listeners, with an atomic `setMany`. Two event stores opened
	 * over one instance see each other's writes, as two handles over one storage file would.
	 */
	static readonly memory: () => Backing = memory
}

/**
 * The key-value store's call metrics, which its `onMetric` option receives ({@link Metric}): `withLabel` labels
 * the calls under it, and a call with no label and no span is labelled `UNLABELLED`.
 */
export const Metrics = { withLabel, UNLABELLED } as const

/** One measured store call, as `onMetric` receives it. */
export type Metric = KvStoreMetric

/** What a {@link Metric} measured. */
export type MetricOp = KvStoreOp

/**
 * Why the key-value store's layer fails to build: the backing holds a newer layout (`StoreLayoutTooNew`), a
 * record it holds does not decode (`StoredRowUndecodable`, naming its key), or a call to it failed (a
 * `StorageFailure`: the backing's own `StorageUnreachable` or `StorageBusy`, or `StorageRejected` for anything
 * else it threw).
 */
export type LayerError = StorageFailure | StoredRowUndecodable | StoreLayoutTooNew

/**
 * The key-value store's layer over `options.backing`: a device's store ({@link Store.Device}: `EventStore`, its
 * reader and writer views, `Sequenced`, `Prunable`, the alias table, the sync ports `SyncQueue`, `SyncInbox` and
 * `SyncStatus`, the hub's `DeviceLedger` and `QuarantineStore`, and the hub's backup-safe watermark,
 * `SyncWatermark`), all from one instance.
 */
export const layer = (registry: SealedEventRegistry, options: KvStoreOptions): Layer.Layer<Store.Device, LayerError> =>
	storeLayer<Store.Device, LayerError, Scope.Scope>(make(registry, options), allSyncPorts)

/**
 * The key-value store for tests: a function from a registry to a layer that builds a new, empty store over a
 * fresh in-memory backing (`Kv.Backing.memory()`) every time it is built. `Verify.stores` and
 * `Verify.model`'s `stores` take it (`stores: [Kv.layerTest]`), and its `storeName` names it in their report.
 */
export const layerTest: ((registry: SealedEventRegistry) => Layer.Layer<Store.Device, LayerError>) & { readonly storeName: "key-value" } =
	Object.assign(
		(registry: SealedEventRegistry) => Layer.suspend(() => layer(registry, { backing: memory() })),
		{ storeName: "key-value" as const }
	)
