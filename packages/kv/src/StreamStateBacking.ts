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
