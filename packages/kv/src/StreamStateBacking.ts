/**
 * Replication state in the key-value store's own backing: the backing as the
 * key-value surface the replicator's stream state is kept in.
 */
import type { StreamStateKV } from "causalog/sync-ports"
import { Option } from "effect"

import type { ListenableKeyValueStore } from "./ListenableKeyValueStore.js"

/**
 * `backing` as the key-value surface of the replicator's stream state, its keys
 * under `options.prefix`: reads, writes and listings see only those keys, so
 * the event store and the stream state share one backing without touching
 * each other's keys.
 *
 * **Example** (Replication state beside the device's events)
 *
 * ```ts
 * import { Layer } from "effect"
 * import { Kv, streamStateBacking } from "@causalog/kv"
 * import { Sync } from "@causalog/sync/device"
 * import { library } from "./library.js"
 *
 * // One backing holds both: the events under "causalog:", the cursors under "causalog:stream:".
 * const backing = Kv.Backing.memory()
 * export const Store = Kv.layer(library, { backing })
 * export const State = Sync.layerStateInBacking(streamStateBacking(backing))
 *
 * // A device's layers read both: `Sync.layerDevice(library, { ..., state: State })` over `Store`.
 * export const Device = Layer.merge(Store, State)
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const streamStateBacking = (
	backing: ListenableKeyValueStore,
	options?: {
		/**
		 * The prefix of every key it writes (default `"causalog:stream:"`),
		 * apart from the event store's keys in the same backing.
		 */
		readonly prefix?: string
	}
): StreamStateKV => {
	const prefix = options?.prefix ?? "causalog:stream:"
	return {
		getString: (key) => Option.fromNullishOr(backing.get(prefix + key)),
		set: (key, value) => backing.set(prefix + key, value),
		remove: (key) => backing.delete(prefix + key),
		getAllKeys: () => backing.keys(prefix).map((key) => key.slice(prefix.length)),
	}
}
