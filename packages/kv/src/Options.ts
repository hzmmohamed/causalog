/** The key-value store's options. */
import type { RetentionOptions } from "causalog/store"
import type { Backing, Metric } from "./Layers.js"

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
