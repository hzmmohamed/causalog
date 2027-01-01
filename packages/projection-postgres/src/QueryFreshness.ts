/**
 * Freshness per query, for the warm layer (`docs/architecture/queries.md` §7): a warm query's lag against its
 * policy's requirement, as a ratio and a health, and the two gauges that carry them.
 *
 * @module
 */
import { Clock, DateTime, Duration, Effect, Metric, Semaphore } from "effect"
import { ReadRange } from "@causalog/projection"
import type { EventStoreReader, Sequenced } from "causalog/store"
import type { ReadFailure } from "causalog"
import type { Context } from "effect"
import type { QueryHealth } from "./Warm.js"

/** A warm query's health: `ok` up to 1× its requirement, `late` above 1×, `stale` above 3×. */
export type Health = QueryHealth["health"]

/** The ratio above which a query is `stale`; above 1 it is `late`. */
export const STALE_ABOVE = 3

/** The health of a `lag / requirement` ratio. */
export const healthOf = (ratio: number): Health => (ratio > STALE_ABOVE ? "stale" : ratio > 1 ? "late" : "ok")

/** The value `causalog_query_health` carries for a health. */
export const healthCode = (health: Health): number => (health === "stale" ? 2 : health === "late" ? 1 : 0)

const ratioGauge = Metric.gauge("causalog_query_lag_ratio", {
	description: "A warm query's lag over its freshness requirement (0 at the head)",
})
const healthGauge = Metric.gauge("causalog_query_health", {
	description: "A warm query's health: 0 ok, 1 late (lag above its requirement), 2 stale (above 3 times it)",
})

/** The store a lag is read from: its reader and its head. */
export interface StoreOf {
	readonly reader: Context.Service.Shape<typeof EventStoreReader>
	readonly sequenced: Sequenced["Service"]
}

/** A lag, and the time (epoch milliseconds) it was measured at. */
export interface Lag {
	readonly lag: Duration.Duration
	readonly at: number
}

/**
 * How long ago the oldest event of `tags` past `checkpoint` was first appended, by the store's record of it
 * (`persistedAt`): zero when none is, as at the head. The warm table takes only its tags, so an event of another tag
 * is no lag. An event this build cannot decode carries no time, so the first one that does is read; when none of the
 * first few does, the lag is zero.
 *
 * `persistedAt` is when the event was first appended, in whichever store that was: an event replicated by sync keeps
 * its device's time, not its arrival here. So a device that reconnects with a backlog of offline events makes the
 * queries over their tags read as far behind as the oldest of them, `stale` for a backlog older than 3× the
 * requirement, until their projectors take them.
 */
export const lagOf = (store: StoreOf, checkpoint: number, tags: ReadonlyArray<string>): Effect.Effect<Lag, ReadFailure> =>
	Effect.gen(function* () {
		const head = yield* store.sequenced.head.current
		if (checkpoint >= head || tags.length === 0) return { lag: Duration.zero, at: yield* Clock.currentTimeMillis }
		const read = yield* ReadRange.readRangeOf(store.reader, store.sequenced)({ after: checkpoint, upTo: head, tags, limit: 8 })
		const first = read.items.find((i) => "stored" in i.item)
		const at = yield* Clock.currentTimeMillis
		if (first === undefined || !("stored" in first.item)) return { lag: Duration.zero, at }
		return { lag: Duration.millis(Math.max(0, at - DateTime.toEpochMillis(first.item.stored.persistedAt))), at }
	})

/**
 * Sets both gauges of a query from one reading, measured `at`. The two are set together, so a reader never sees the
 * ratio of one reading with the health of another, and a reading older than the one the gauges carry is dropped, so
 * a slow reading never overwrites a newer one.
 */
export const makeGauges = Effect.map(Semaphore.make(1), (lock) => {
	const lastAt = new Map<string, number>()
	return (query: string, ratio: number, at: number) => {
		const tags = { query }
		return lock.withPermit(
			Effect.suspend(() => {
				if (at < (lastAt.get(query) ?? Number.NEGATIVE_INFINITY)) return Effect.void
				lastAt.set(query, at)
				return Effect.all(
					[
						Metric.update(Metric.withAttributes(ratioGauge, tags), ratio),
						Metric.update(Metric.withAttributes(healthGauge, tags), healthCode(healthOf(ratio))),
					],
					{ discard: true }
				)
			})
		)
	}
})

/** The ratio of `lag` to `requirement`; a zero requirement makes any lag infinitely late. */
export const ratioOf = (lag: Duration.Duration, requirement: Duration.Duration): number => {
	const lagMs = Duration.toMillis(lag)
	const requirementMs = Duration.toMillis(requirement)
	return lagMs === 0 ? 0 : requirementMs === 0 ? Number.POSITIVE_INFINITY : lagMs / requirementMs
}

/**
 * Runs each query's reading apart: one that fails is logged at warning, naming its query, and the others still set
 * their gauges. The failed query's gauges keep their last value until a reading succeeds.
 */
export const eachApart = (
	readings: ReadonlyArray<{ readonly query: string; readonly reading: Effect.Effect<unknown, unknown> }>
): Effect.Effect<void> =>
	Effect.forEach(
		readings,
		({ query, reading }) =>
			reading.pipe(
				Effect.catchCause((cause) =>
					Effect.logWarning(`Warm.layer: the freshness of ${query} could not be read; its gauges keep their last value`, cause)
				)
			),
		{ concurrency: 4, discard: true }
	)
