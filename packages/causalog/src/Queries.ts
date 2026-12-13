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
 */
import { Effect, Equal, Stream } from "effect"

import { runInOrder } from "./Fold.js"
import { EventStoreReader } from "./EventStore.js"
import type { PersistedStorageError } from "./StoreErrors.js"
import { positionAtOrBefore } from "./Position.js"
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
		return yield* foldAt(store, query, params, frontier)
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
