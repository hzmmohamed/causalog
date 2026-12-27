/**
 * Store-call metrics of the key-value store (`Kv.Metrics`): what one call cost
 * and how much of the index it visited. Reported only to the `onMetric`
 * option; without it each measured site costs one `undefined` check.
 *
 * Per op:
 * - INDEX_BUILD, once when the store opens: `scanned` = keys read, `hits` = events indexed.
 * - QUERY_STREAM / QUERY_COUNT: `scanned` = index entries visited (the
 *   filter's tag lists), `hits` = entries returned.
 * - SUBSCRIBE: `scanned` = index entries visited for the backlog, `hits` =
 *   backlog entries the filter admits.
 * - PUBLISH, one per batch of arrivals published: `scanned` = 0, `hits` = arrivals.
 * - APPEND: `hits` = events written.
 * - DELETE: `scanned` = index entries visited for the descendant check,
 *   `hits` = events deleted.
 */
import { Context, Effect, Option } from "effect"

/** What a metric measured. */
export type KvStoreOp = "INDEX_BUILD" | "QUERY_STREAM" | "QUERY_COUNT" | "SUBSCRIBE" | "PUBLISH" | "APPEND" | "DELETE"

/** One measured store call. */
export interface KvStoreMetric {
	readonly op: KvStoreOp
	/** A code identifier (a span name or an explicit label), never free text. */
	readonly label: string
	readonly ms: number
	readonly scanned: number
	readonly hits: number
}

/** The label of a call with no explicit label and no span. */
export const UNLABELLED = "UNLABELLED"

/** An explicit label for the store calls under it; beats the span name. */
export const StoreCallLabel = Context.Reference<string>("causalog/kv/StoreCallLabel", {
	defaultValue: () => UNLABELLED,
})

/** Labels every store call `self` makes; the label beats the span name. */
export const withLabel =
	(label: string) =>
	<A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
		Effect.provideService(self, StoreCallLabel, label)

/**
 * The label of the current store call: the {@link StoreCallLabel} a caller
 * set, else the current span's name, else {@link UNLABELLED}.
 */
export const resolveCallLabel: Effect.Effect<string> = Effect.gen(function* () {
	const explicit = yield* StoreCallLabel
	if (explicit !== UNLABELLED) return explicit
	const span = yield* Effect.option(Effect.currentSpan)
	return Option.match(span, { onNone: () => UNLABELLED, onSome: (s) => s.name })
})

/** Nanosecond pair to milliseconds. */
export const elapsedMs = (startNanos: bigint, endNanos: bigint): number => Number(endNanos - startNanos) / 1_000_000
