/** The key-value store's options. */
import type { RetentionOptions } from "causalog/store"
import type { Backing, Metric } from "./Layers.js"

/**
 * What `Kv.layer` takes: the backing, the prefix of the store's keys, a metrics callback and the retention options.
 *
 * @since 0.1.0
 * @experimental
 */
export interface KvStoreOptions extends RetentionOptions {
	/** The backing the store reads and writes (`Kv.Backing.memory()`, or an application's own `Kv.Backing`). */
	readonly backing: Backing
	/**
	 * The prefix of every key the store writes (default `"causalog:"`), so
	 * one backing can hold several stores, or other data beside one.
	 */
	readonly prefix?: string
	/**
	 * Called once per measured store call (`Kv.Metric`), labelled by
	 * `Kv.Metrics.withLabel` or the current span. Absent by default, and then
	 * each measured site costs one `undefined` check.
	 */
	readonly onMetric?: (metric: Metric) => void
}
