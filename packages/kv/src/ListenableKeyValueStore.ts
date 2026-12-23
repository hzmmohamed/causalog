/**
 * The backing the key-value store runs on: a synchronous, listenable map of
 * strings. An application adapts its own storage to it; this package ships a
 * memory one ({@link ListenableKeyValueStore.memory}) and no driver.
 */

/** One write of {@link ListenableKeyValueStore.setMany}: a key and its new value. */
export type KeyValueEntry = readonly [key: string, value: string]

/** Removes a listener {@link ListenableKeyValueStore.listen} registered. */
export type StopListening = () => void

/**
 * A synchronous key-value store that tells its listeners which key changed.
 * Each member may throw. To say the storage cannot be reached now, or is busy,
 * a member throws the core's `StorageUnreachable` or `StorageBusy` (from
 * `causalog`), and the event store fails with that same error, which a caller
 * may retry; anything else a member throws, the event store reports as
 * `StorageRejected`, with the thrown value as its `cause`.
 */
export interface ListenableKeyValueStore {
	/** The value of `key`, or `undefined` when it has none. */
	readonly get: (key: string) => string | undefined
	readonly set: (key: string, value: string) => void
	/**
	 * Writes every entry, all or none: when it throws, none of them is
	 * written. Optional: without it the store writes a chain's events one by
	 * one, parents first, so a failure midway leaves a valid prefix of the
	 * chain (every written event's parents are written) and the append fails.
	 */
	readonly setMany?: (entries: ReadonlyArray<KeyValueEntry>) => void
	/** Removes `key`; whether it had a value. */
	readonly delete: (key: string) => boolean
	/** Every key that starts with `prefix`, in any order. */
	readonly keys: (prefix: string) => ReadonlyArray<string>
	/**
	 * Calls `listener` with each key that is set or deleted afterwards, by
	 * this handle or by any other over the same storage, until stopped.
	 */
	readonly listen: (listener: (key: string) => void) => StopListening
}

/**
 * A {@link ListenableKeyValueStore} held in memory: a map and its listeners,
 * with an atomic `setMany`. Two event stores opened over one instance see
 * each other's writes, as two handles over one storage file would.
 */
const memory = (): ListenableKeyValueStore => {
	const data = new Map<string, string>()
	const listeners = new Set<(key: string) => void>()
	const notify = (key: string) => {
		for (const listener of [...listeners]) listener(key)
	}
	return {
		get: (key) => data.get(key),
		set: (key, value) => {
			data.set(key, value)
			notify(key)
		},
		// Written in full before any listener hears of it: a listener reads every entry already there.
		setMany: (entries) => {
			for (const [key, value] of entries) data.set(key, value)
			for (const [key] of entries) notify(key)
		},
		delete: (key) => {
			const existed = data.delete(key)
			if (existed) notify(key)
			return existed
		},
		keys: (prefix) => [...data.keys()].filter((key) => key.startsWith(prefix)),
		listen: (listener) => {
			listeners.add(listener)
			return () => {
				listeners.delete(listener)
			}
		},
	}
}

/** Backings of the key-value store. */
export const ListenableKeyValueStore = {
	/** A fresh {@link ListenableKeyValueStore} in memory. */
	memory,
} as const
