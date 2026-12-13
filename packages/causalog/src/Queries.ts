/**
 * The one-shot reference engine (`docs/architecture/queries.md` §2–3, Q02):
 * reads a query's sources with `query` up to a frontier, puts them in
 * `(occurredAt, id)` order and folds them in process. It is the oracle every
 * faster path (fold caches, SQL accelerators) is tested against.
 *
 * On one store a frontier is one store {@link Position} (`queries.md` §4), and
 * read-your-writes (`{ after: token }`, Q03) needs no waiting: the engine reads
 * at the head, which is at or past every position the store issued, and refuses
 * a token it cannot meet at once.
 *
 * Live answers (`watch`, U03): the first answer at the head, then the query
 * re-folded (no incremental fold) each time the store delivers an event its
 * sources match, once per delivered batch, at the batch's last position. An
 * answer equal to the one before it is not emitted. The live path reads the
 * store's `subscribe`, never `Sequenced.head`, so it works on any store.
 *
 * With a {@link FoldCache} in context (Q06, `queries.md` §11.1:
 * `Effect.provide(Queries.FoldCache.memory())`), `run` keeps the
 * fold's state at the frontier it answered at and, next time, reads only the
 * sources' events after it. The answer is the same as without the cache.
 */
import { Effect, Equal, Metric, Option, Stream } from "effect"

import { FoldCache, keyOf } from "./FoldCache.js"

export {
	FoldCache,
	type FoldCacheEntry,
	type FoldCacheShape,
	type MemoryFoldCacheOptions,
} from "./FoldCache.js"
import { inOrder, runInOrder } from "./Fold.js"
import { EventStoreReader } from "./EventStore.js"
import type { PersistedStorageError } from "./StoreErrors.js"
import { decodePosition, positionAtOrBefore } from "./Position.js"
import type { Fold, Incremental } from "./Fold.js"
import type { FoldCacheShape } from "./FoldCache.js"
import type { AnyQuery } from "./QueryRegistry.js"
import type { DateTime } from "effect"
import type { Position, PositionAhead, PositionFromAnotherInstance, QueryBounds } from "./Position.js"
import type { AnswerOf, ParamsOf, Query } from "./Query.js"

/** A query's answer and what it includes. */
export interface Answer<A> {
	readonly value: A
	/**
	 * What the answer includes: every event of the sources at or before this
	 * store position.
	 */
	readonly frontier: Position
}

/**
 * A commit token (`queries.md` §4): on one store, the position a write left
 * the store at. A command's result (`CommandSuccess`) is one, as is an
 * append's result.
 */
export interface CommitToken {
	readonly position: Position
}

/** `run` as of the store's head, or as of a frontier. */
export interface RunUpTo {
	/**
	 * The answer as of this frontier (for `Verify` and reproducible reports): a
	 * position this store issued. Absent: as of the store's current head.
	 */
	readonly upTo?: Position
	readonly after?: never
}

/** `run` with read-your-writes. */
export interface RunAfter {
	/**
	 * The answer includes every event the token names. A token past the
	 * store's head fails with `PositionAhead`, and one from another store
	 * instance with `PositionFromAnotherInstance`, both at once.
	 */
	readonly after: CommitToken
	readonly upTo?: never
}

export type RunOptions = RunUpTo | RunAfter

/**
 * Folds the query's sources for `params` as of the store's current head (or
 * `options.upTo`), in `(occurredAt, id)` order. With `options.after`, the
 * answer includes the writes the token names.
 */
export function run<Q extends Query<string, never, unknown, any>>(
	query: Q,
	params: ParamsOf<Q>,
	options?: RunUpTo
): Effect.Effect<Answer<AnswerOf<Q>>, PersistedStorageError | PositionFromAnotherInstance, EventStoreReader>
export function run<Q extends Query<string, never, unknown, any>>(
	query: Q,
	params: ParamsOf<Q>,
	options: RunAfter
): Effect.Effect<
	Answer<AnswerOf<Q>>,
	PersistedStorageError | PositionFromAnotherInstance | PositionAhead,
	EventStoreReader
>
export function run<Q extends Query<string, never, unknown, any>>(
	query: Q,
	params: ParamsOf<Q>,
	options?: RunOptions
): Effect.Effect<
	Answer<AnswerOf<Q>>,
	PersistedStorageError | PositionFromAnotherInstance | PositionAhead,
	EventStoreReader
> {
	return Effect.gen(function* () {
		const store = yield* EventStoreReader
		// The head as a position: an empty context reads nothing and carries `at`.
		const frontier = options?.upTo ?? (yield* store.captureContext({})).at
		// One store: the head is at or past every position it issued, so `after` is a check, not a wait.
		if (options?.after !== undefined) yield* Effect.fromResult(positionAtOrBefore(options.after.position, frontier))
		const cache = yield* Effect.serviceOption(FoldCache)
		const incremental = (query.fold as Fold<AnswerOf<Q>, never>).incremental
		const key = Option.isSome(cache) && incremental !== undefined ? keyOf(query as unknown as AnyQuery, params) : Option.none()
		if (Option.isNone(cache) || incremental === undefined || Option.isNone(key)) return yield* foldAt(store, query, params, frontier)
		const readFrom = (from: Position | undefined) =>
			read(store, query, params, from === undefined ? { upTo: frontier } : { from, upTo: frontier })
		const value = yield* cachedFold(cache.value, key.value, incremental, frontier, readFrom)
		return { value, frontier }
	}).pipe(Effect.withSpan("Queries.run", { attributes: { "query.name": query.name } }))
}

type Reader = EventStoreReader["Service"]

const sourcesOf = <Q extends Query<string, never, unknown, any>>(store: Reader, query: Q, params: ParamsOf<Q>) =>
	(query.sources as (p: ParamsOf<Q>) => Parameters<typeof store.query>[0])(params)

/** The query's sources read with `bounds`, as a stream. */
const read = <Q extends Query<string, never, unknown, any>>(
	store: Reader,
	query: Q,
	params: ParamsOf<Q>,
	bounds: QueryBounds
) => Effect.flatMap(store.query(sourcesOf(store, query, params), bounds), Stream.runCollect)

/** The answer as of `frontier`: the sources up to it, folded in `(occurredAt, id)` order. */
const foldAt = <Q extends Query<string, never, unknown, any>>(
	store: Reader,
	query: Q,
	params: ParamsOf<Q>,
	frontier: Position
): Effect.Effect<Answer<AnswerOf<Q>>, PersistedStorageError | PositionFromAnotherInstance> =>
	Effect.map(read(store, query, params, { upTo: frontier }), (events) => ({
		value: runInOrder(query.fold, events) as AnswerOf<Q>,
		frontier,
	}))

/** Options of `watch`. */
export interface WatchOptions {
	/**
	 * Read-your-writes: every answer includes the events the token names. A
	 * token past the store's head fails with `PositionAhead`, and one from
	 * another store instance with `PositionFromAnotherInstance`, at once (on
	 * one store the head is at or past every position it issued).
	 */
	readonly after?: CommitToken
	/**
	 * Resume: the frontier of the last answer the caller holds (a Server-Sent
	 * Events `Last-Event-ID`, say). The first answer is emitted only if an
	 * event the sources match was stored after it; otherwise the stream waits
	 * for the next one. A position from another store instance fails with
	 * `PositionFromAnotherInstance`.
	 */
	readonly from?: Position
}

/**
 * The query's answers as they change: the first at the store's head (with
 * `from`, only if the sources matched an event stored after it), then one
 * each time the store delivers events the sources match, re-folded at the
 * last delivered position. Consecutive answers never have equal values
 * (`Equal.equals`): an append the sources match that leaves the answer as it
 * was emits nothing, and neither does an append they do not match. The
 * stream does not end on its own; interrupt it to stop watching.
 */
export const watch = <Q extends Query<string, never, unknown, any>>(
	query: Q,
	params: ParamsOf<Q>,
	options?: WatchOptions
): Stream.Stream<
	Answer<AnswerOf<Q>>,
	PersistedStorageError | PositionFromAnotherInstance | PositionAhead,
	EventStoreReader
> =>
	Stream.unwrap(
		Effect.gen(function* () {
			const store = yield* EventStoreReader
			const head = (yield* store.captureContext({})).at
			if (options?.after !== undefined) yield* Effect.fromResult(positionAtOrBefore(options.after.position, head))
			// Attach before folding: an append after `head` is delivered, one at or before it is in the first answer.
			const live = yield* store.subscribe(sourcesOf(store, query, params), { from: head })
			const first = yield* foldAt(store, query, params, head)
			const unchanged =
				options?.from !== undefined &&
				(yield* Effect.map(read(store, query, params, { from: options.from, upTo: head }), (events) => events.length === 0))
			const changes = live.pipe(
				Stream.chunks,
				Stream.mapEffect((batch) => foldAt(store, query, params, batch[batch.length - 1]!.position))
			)
			const answers = Stream.concat(Stream.succeed(first), changes).pipe(
				Stream.changesWith((a, b) => Equal.equals(a.value, b.value))
			)
			return unchanged ? Stream.drop(answers, 1) : answers
		})
	).pipe(Stream.withSpan("Queries.watch", { attributes: { "query.name": query.name } }))

// ============================================================================
// Fold caches (Q06)
// ============================================================================

/**
 * What a cached `run` did, as the span attribute `foldCache.outcome` and the
 * metric `causalog_fold_cache_total{outcome}`:
 *
 * - `miss`: no entry; folded from scratch and stored.
 * - `advanced`: the entry advanced with the events after its frontier (none, at the same frontier).
 * - `refold`: the entry could not take the new events (a `reduce` meeting a late
 *   event with an earlier `occurredAt`); folded from scratch and stored.
 * - `dropped`: the entry's frontier is from another store instance (a store
 *   restored from a backup); dropped, folded from scratch and stored.
 * - `behind`: the run asked for a frontier (`upTo`) before the entry's;
 *   folded from scratch, the entry kept.
 */
export type FoldCacheOutcome = "miss" | "advanced" | "refold" | "dropped" | "behind"

const foldCacheRuns = Metric.counter("causalog_fold_cache_total", {
	description: "Cached query runs by outcome (miss, advanced, refold, dropped, behind)",
})

/**
 * How two positions compare: negative, zero or positive as `a` is before, at
 * or after `b`; `None` when they are from different store instances or do not
 * decode. A position without an instance (`sequencePosition`) is read as the
 * other's own, as the stores read it.
 */
const comparePositions = (a: Position, b: Position): Option.Option<number> => {
	const ea = decodePosition(a)
	const eb = decodePosition(b)
	if (Option.isNone(ea) || Option.isNone(eb)) return Option.none()
	const ia = ea.value.instance
	const ib = eb.value.instance
	if (ia !== undefined && ib !== undefined && ia !== ib) return Option.none()
	return Option.some(ea.value.seq - eb.value.seq)
}

/** What the cache needs of an event: its place in `(occurredAt, id)` order. */
interface Ordered {
	readonly occurredAt: DateTime.Utc
	readonly id: string
}

/** The fold's answer at `frontier` through the cache: advanced from its entry, or folded afresh. */
const cachedFold = <A, E>(
	cache: FoldCacheShape,
	key: string,
	incremental: Incremental<A, never>,
	frontier: Position,
	read: (from: Position | undefined) => Effect.Effect<Iterable<Ordered>, E>
): Effect.Effect<A, E> =>
	Effect.gen(function* () {
		const advance = (state: unknown, events: Iterable<Ordered>) =>
			incremental.advance(state, inOrder(events as Iterable<never>))
		const fresh = Effect.map(read(undefined), (events) =>
			// From the empty state every fold advances.
			Option.getOrThrow(advance(incremental.empty(), events))
		)
		const settle = (outcome: FoldCacheOutcome, state: unknown, store: boolean) =>
			Effect.gen(function* () {
				if (store) yield* cache.set(key, { state, frontier })
				yield* Effect.annotateCurrentSpan("foldCache.outcome", outcome)
				yield* Metric.update(Metric.withAttributes(foldCacheRuns, { outcome }), 1)
				return incremental.answer(state)
			})

		const entry = yield* cache.get(key)
		if (Option.isNone(entry)) return yield* settle("miss", yield* fresh, true)
		const order = comparePositions(entry.value.frontier, frontier)
		// Another instance's frontier (a restore from backup): the entry is gone. If
		// the asked-for frontier is the foreign one, the read fails as it would uncached.
		if (Option.isNone(order)) {
			const state = yield* fresh
			yield* cache.delete(key)
			return yield* settle("dropped", state, true)
		}
		// Asked for a frontier before the entry's: answer from scratch, keep the newer entry.
		if (order.value > 0) return yield* settle("behind", yield* fresh, false)
		if (order.value === 0) return yield* settle("advanced", entry.value.state, false)
		const advanced = advance(entry.value.state, yield* read(entry.value.frontier))
		if (Option.isSome(advanced)) return yield* settle("advanced", advanced.value, true)
		return yield* settle("refold", yield* fresh, true)
	})
