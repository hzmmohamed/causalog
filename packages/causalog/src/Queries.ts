/**
 * The one-shot reference engine (`docs/architecture/queries.md` §2–3):
 * reads a query's sources with `query` up to a frontier, puts them in
 * `(occurredAt, id)` order and folds them in process. It is the oracle every
 * faster path (fold caches, SQL accelerators) is tested against.
 *
 * On one store a frontier is one store {@link Position} (`queries.md` §4), and
 * read-your-writes (`{ after: token }`) needs no waiting: the engine reads
 * at the head, which is at or past every position the store issued, and refuses
 * a token it cannot meet at once.
 *
 * Live answers (`watch`): the first answer at the head, then the query
 * re-folded (no incremental fold) each time the store delivers an event its
 * sources match, once per delivered batch, at the batch's last position. An
 * answer equal to the one before it is not emitted. The live path reads the
 * store's `subscribe`, never `Sequenced.head`, so it works on any store.
 *
 * With a {@link FoldCache} in context (`queries.md` §11.1:
 * `Effect.provide(Queries.FoldCache.layerMemory())`), `run` keeps the
 * fold's state at the frontier it answered at and, next time, reads only the
 * sources' events after it. The answer is the same as without the cache.
 *
 * A reducer fold (`docs/architecture/reducers.md`) is answered by one
 * SQL statement when the store provides {@link ReducerSql} (Postgres, SQLite)
 * and no fold cache is in context; the in-memory triple is the reference it
 * equals. `{ explain: true }` answers with the reference engine and a witness
 * per field (§3.4).
 *
 * With a warm table in context (`WarmFolds`), `run` reads the answer
 * from it when the table is exactly at the frontier, before any other engine.
 *
 * Bounds (`queries.md` §6): a query with a `bound` and no materialisation
 * policy (`Materialize`) is refused by `run` with `QueryBoundExceeded` when
 * the events its answer covers, counted as the reference engine reads them
 * (the events its sources select up to the frontier), exceed the bound
 * (Q07-2). The reference fold counts what it read; a reducer answered by SQL
 * counts the same events with a `count` statement at the same frontier; a
 * fold cache counts the events it re-reads from scratch (a miss, a drop, a
 * read behind its entry, a refold). Only a warm answer and a cached advance
 * are exempt. `watch` does not refuse.
 *
 * A query read from a declared projector's tables (`Projector.query` of
 * `@causalog/projection-postgres`) is answered only by the warm layer that
 * keeps its projector, at the projector's checkpoint: the answer's frontier
 * is the checkpoint, which may be behind the head, and a token (`after`) past
 * it fails with `PositionAhead` rather than being answered behind it. Without
 * that layer `run` fails with `QueryUnserved`. Such a query takes no `upTo`
 * and no `explain` (its tables hold one frontier, and it has no fold).
 *
 * A query's own accelerator (`Accelerate.sql`, for a `list` or `reduce` fold)
 * answers in place of the reference fold when the store provides
 * {@link ReducerSql}, under the same conditions as a reducer's SQL.
 *
 * The shadow read (`Effect.provide(Queries.shadow())`, for tests): `run`
 * answers by its engine and by the reference fold at the same frontier, and
 * dies with {@link ShadowReadDiffered} when the two differ; and a query with
 * a template (`Query.template`) dies when its sources for the parameters are
 * not the template filled in with them. Without it, `run` trusts its engine
 * and reads once.
 *
 * @since 0.1.0
 * @public
 */
import { Context, Effect, Equal, Layer, Metric, Option, Stream } from "effect"
import { SqlClient } from "effect/sql"

import { FoldCache, keyOf } from "./FoldCache.js"
import { checkParams } from "./InputInvalid.js"
import { QueryBoundExceeded, QueryUnserved, ShadowReadDiffered } from "./Query.js"

export {
	FoldCache,
	type FoldCacheEntry,
	type FoldCacheShape,
	type MemoryFoldCacheOptions,
} from "./FoldCache.js"
import { inOrder } from "./Fold.js"
import { EventStoreReader } from "./EventStore.js"
import { groupPaths, tripleOf, witnessOf } from "./Reducer.js"
import { planReducers, ReducerSql } from "./ReducerSql.js"
import { WarmFolds } from "./WarmFolds.js"
import { fill, sameFilter } from "./SourceTemplate.js"
import type { InputInvalid } from "./InputInvalid.js"
import type { ReadFailure } from "./StoreErrors.js"
import { decodePosition, encodePosition, positionAtOrBefore, sequencePosition } from "./Position.js"
import type { Fold, FoldContext, Incremental } from "./Fold.js"
import type { ReducerEvent, Witness } from "./Reducer.js"
import type { ReducerPlan } from "./ReducerSql.js"
import type { Accelerator } from "./Accelerate.js"
import type { EventStoreReaderShape } from "./EventStore.js"
import type { FoldCacheShape } from "./FoldCache.js"
import type { AnyQuery } from "./QueryRegistry.js"
import type { AnyRegistry } from "./EventRegistry.js"
import type { FilterExpr } from "./LineageEventFilter.js"
import type { DateTime } from "effect"
import type { Position, PositionAhead, PositionFromAnotherInstance, QueryBounds } from "./Position.js"
import type { AnswerOf, ParamsOf, Query, QueryBound } from "./Query.js"

/**
 * A query's answer and what it includes.
 *
 * @since 0.1.0
 * @public
 */
export interface Answer<A> {
	readonly value: A
	/**
	 * What the answer includes: every event of the sources at or before this
	 * store position (the answer's frontier, which on one store is one
	 * position). An answer is a {@link CommitToken}: `upTo` and `after` take it.
	 */
	readonly position: Position
	/**
	 * Why the answer is what it is, when the run asked (`{ explain: true }`):
	 * per reducer, the event(s) it came from (`reducers.md` §3.4); for `list`
	 * and `reduce`, every event folded.
	 */
	readonly witness?: Witness
}

/**
 * A commit token (`queries.md` §4): anything with a store position. A
 * command's result (`CommandSuccess`) is one (the position its write left the
 * store at), as is an append's result and a query's answer (the position it
 * read up to). `run`'s `upTo` and `after` take one; a bare position is
 * `{ position }`.
 *
 * @since 0.1.0
 * @public
 */
export interface CommitToken {
	readonly position: Position
}

/**
 * `run` as of the store's head, or as of a frontier.
 *
 * @since 0.1.0
 * @public
 */
export interface RunUpTo {
	/**
	 * The answer as of this token's position (for `Verify` and reproducible
	 * reports): an earlier answer, a command's result, or `{ position }` with a
	 * position this store issued. Absent: as of the store's current head.
	 */
	readonly upTo?: CommitToken
	readonly after?: never
	/** Answer with a witness (`Answer.witness`), from the reference engine. */
	readonly explain?: boolean
}

/**
 * `run` with read-your-writes.
 *
 * @since 0.1.0
 * @public
 */
export interface RunAfter {
	/**
	 * The answer includes every event the token names. A token past the
	 * store's head fails with `PositionAhead`, and one from another store
	 * instance with `PositionFromAnotherInstance`, both at once. For a query
	 * read from a declared projector's tables, a token past the projector's
	 * checkpoint (behind the head) fails with `PositionAhead` too, its `head`
	 * the checkpoint's position: retry once the projector catches up.
	 */
	readonly after: CommitToken
	readonly upTo?: never
	/** Answer with a witness (`Answer.witness`), from the reference engine. */
	readonly explain?: boolean
}

/**
 * @since 0.1.0
 * @public
 */
export type RunOptions = RunUpTo | RunAfter

/**
 * Folds the query's sources for `params` as of the store's current head (or
 * `options.upTo`), in `(occurredAt, id)` order. With `options.after`, the
 * answer includes the writes the token names. The parameters are checked
 * against the query's `params` schema first: one that does not fit fails
 * with `InputInvalid`, naming the query and the parameter.
 *
 * **Example** (Asking whether a book was ever lent)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Actor, Commands, Queries } from "causalog"
 * import { Memory } from "causalog/memory"
 * import { BookAdded, EverLoaned, LoanBook, library, MemberRegistered } from "./library.js"
 *
 * const program = Effect.gen(function* () {
 *   const book = (yield* Commands.run(BookAdded, { title: "Emma", isbn: "978-0141439587" })).ids.bookAdded
 *   const member = (yield* Commands.run(MemberRegistered, { name: "Mary" })).ids.memberRegistered
 *   const before = yield* Queries.run(EverLoaned, { book })
 *   const loan = yield* Commands.run(LoanBook, { book, member, day: "2026-12-14" })
 *   // Read-your-writes: the answer includes the loan just appended.
 *   const after = yield* Queries.run(EverLoaned, { book }, { after: loan })
 *   return [before.value, after.value]
 * })
 *
 * Effect.runPromise(program.pipe(Actor.provide(Actor.test()), Effect.provide(Memory.layer(library)))).then(console.log)
 * // [ false, true ]
 * ```
 *
 * @since 0.1.0
 * @public
 */
export function run<Q extends Query<string, never, unknown, any>>(
	query: Q,
	params: ParamsOf<Q>,
	options?: RunUpTo
): Effect.Effect<
	Answer<AnswerOf<Q>>,
	ReadFailure | PositionFromAnotherInstance | QueryBoundExceeded | InputInvalid | UnservedOf<Q>,
	EventStoreReader
>
export function run<Q extends Query<string, never, unknown, any>>(
	query: Q,
	params: ParamsOf<Q>,
	options: RunAfter
): Effect.Effect<
	Answer<AnswerOf<Q>>,
	ReadFailure | PositionFromAnotherInstance | PositionAhead | QueryBoundExceeded | InputInvalid | UnservedOf<Q>,
	EventStoreReader
>
export function run<Q extends Query<string, never, unknown, any>>(
	query: Q,
	input: ParamsOf<Q>,
	options?: RunOptions
): Effect.Effect<
	Answer<AnswerOf<Q>>,
	ReadFailure | PositionFromAnotherInstance | PositionAhead | QueryBoundExceeded | InputInvalid | QueryUnserved,
	EventStoreReader
> {
	return Effect.gen(function* () {
		// The parameters are checked as they are typed, so a cast one fails as `InputInvalid` (QR-1).
		const params = (yield* checkParams(query, input)) as ParamsOf<Q>
		const store = yield* EventStoreReader
		// The head as a position: an empty context reads nothing and carries `at`.
		// A bare position is a type error; a cast one would otherwise read at the head, unnoticed.
		if (typeof options?.upTo === "string" || typeof options?.after === "string")
			return yield* Effect.die(new Error("Queries.run: upTo and after take { position }"))
		// Under the shadow, an engine's answer is checked against the reference fold's at the same frontier, and the
		// sources against the template detected from them.
		const shadowed = Option.isSome(yield* Effect.serviceOption(ShadowRead))
		if (shadowed) yield* sourcesAgree(query, params)
		const frontier = options?.upTo?.position ?? (yield* store.captureContext({})).at
		// One store: the head is at or past every position it issued, so `after` is a check, not a wait.
		if (options?.after !== undefined) yield* Effect.fromResult(positionAtOrBefore(options.after.position, frontier))
		// A declared projector's query: its warm layer's answer at the projector's checkpoint, or refused.
		if (query.declared !== undefined) return yield* runDeclared(query, params, frontier, options)
		const fold = query.fold as Fold<AnswerOf<Q>, never>
		const readFrom = (from: Position | undefined) =>
			read(store, query, params, from === undefined ? { upTo: frontier } : { from, upTo: frontier })
		// The bound of a query with no policy, checked by every engine that reads history (`queries.md` §6).
		const bound = query.materialize === undefined ? query.bound : undefined
		if (options?.explain === true) {
			const events = inOrder(yield* readFrom(undefined))
			yield* withinBound(query, bound, events.length)
			const context = yield* contextFor(store, fold, events)
			const value = fold.run(events as never, context)
			return { value, position: frontier, witness: witnessOf(fold, events as ReadonlyArray<ReducerEvent>, context) }
		}
		const checked = (engine: ShadowReadDiffered["engine"], value: AnswerOf<Q>) =>
			shadowed
				? Effect.flatMap(foldAt(store, query, params, frontier), (reference) =>
						Equal.equals(value, reference.value)
							? Effect.succeed({ value, position: frontier })
							: Effect.die(new ShadowReadDiffered({ query: query.name, engine, answer: value, reference: reference.value }))
					)
				: Effect.succeed({ value, position: frontier })
		// A warm table exactly at the frontier answers first (QL03b); otherwise the engines below do.
		const warm = yield* Effect.serviceOption(WarmFolds)
		if (Option.isSome(warm)) {
			const answered = yield* warm.value.read(query as unknown as AnyQuery, params, frontier)
			if (Option.isSome(answered)) {
				yield* Effect.annotateCurrentSpan("query.engine", "warm")
				return yield* checked("warm", answered.value as AnswerOf<Q>)
			}
		}
		const cache = yield* Effect.serviceOption(FoldCache)
		const incremental = fold.incremental
		const key = Option.isSome(cache) && incremental !== undefined ? keyOf(query as unknown as AnyQuery, params) : Option.none()
		if (Option.isNone(cache) || incremental === undefined || Option.isNone(key)) {
			const sql = yield* Effect.serviceOption(ReducerSql)
			// A query's own accelerator, when the store's SQL can run it.
			const accelerating = Option.flatMap(sql, ({ dialect, table, client }) =>
				query.accelerate !== undefined && dialect !== undefined && table !== undefined && client !== undefined
					? Option.some({ accelerator: query.accelerate as Accelerator<AnswerOf<Q>>, dialect, table, client })
					: Option.none()
			)
			const own = Option.getOrUndefined(accelerating)
			const planned =
				Option.isSome(sql) && own === undefined ? planOf(query as unknown as AnyQuery) : Option.none()
			if (Option.isSome(sql) && (own !== undefined || Option.isSome(planned))) {
				yield* Effect.annotateCurrentSpan("query.engine", own === undefined ? "sql" : "accelerator")
				const sources = sourcesOf(store, query, params) as never
				// The events the reference engine would read, counted in SQL at the same frontier (Q07-2).
				if (bound !== undefined) {
					const counting = countPlanOf(query.registry)
					const covered = counting.decode(yield* sql.value.answer(counting.statement, sources, { upTo: frontier }))
					yield* withinBound(query, bound, covered as number)
				}
				if (own !== undefined) {
					const { dialect, table, client } = own
					const upToSequence = yield* Option.match(decodePosition(frontier), {
						onNone: () => Effect.die(new Error(`Queries.run: the frontier ${frontier} is not a sequence position`)),
						onSome: (envelope) => Effect.succeed(envelope.seq),
					})
					const value = yield* own.accelerator
						.answer({ dialect, table, params, upTo: frontier, upToSequence })
						.pipe(Effect.provideService(SqlClient.SqlClient, client), Effect.orDie)
					return yield* checked("accelerator", value)
				}
				const rows = yield* sql.value.answer(Option.getOrThrow(planned).statement, sources, {
					upTo: frontier,
				})
				return yield* checked("sql", Option.getOrThrow(planned).decode(rows) as AnswerOf<Q>)
			}
			return yield* foldAt(store, query, params, frontier, (read) => withinBound(query, bound, read))
		}
		const value = yield* cachedFold(
			cache.value,
			key.value,
			incremental,
			frontier,
			(from) =>
				Effect.flatMap(readFrom(from), (events) =>
					Effect.map(contextFor(store, fold, events), (context) => ({ events, context }))
				),
			(read) => withinBound(query, bound, read)
		)
		return yield* checked("foldCache", value as AnswerOf<Q>)
	}).pipe(Effect.withSpan("Queries.run", { attributes: { "query.name": query.name } }))
}

type Reader = EventStoreReader["Service"]

/** `QueryUnserved` for a query read from a declared projector's tables (`Query.declared`); nothing for another. */
type UnservedOf<Q> = Q extends { readonly declared: object } ? QueryUnserved : never

/**
 * A declared projector's query (`Query.declared`): answered by the warm layer that keeps its projector, with the
 * projector's checkpoint as the answer's frontier (as the head's position, its sequence replaced). A token past the
 * checkpoint fails with `PositionAhead`: the tables do not include it yet.
 */
const runDeclared = <Q extends Query<string, never, unknown, any>>(
	query: Q,
	params: ParamsOf<Q>,
	head: Position,
	options: RunOptions | undefined
): Effect.Effect<Answer<AnswerOf<Q>>, ReadFailure | PositionFromAnotherInstance | PositionAhead | QueryUnserved> =>
	Effect.gen(function* () {
		if (options?.upTo !== undefined || options?.explain === true)
			return yield* Effect.die(
				new Error(`Queries.run: "${query.name}" is read from a declared projector's tables, at its checkpoint: it takes no upTo and no explain`)
			)
		const warm = yield* Effect.serviceOption(WarmFolds)
		const declared = Option.flatMapNullishOr(warm, (service) => service.declared)
		if (Option.isNone(declared)) return yield* Effect.fail(new QueryUnserved({ query: query.name }))
		const answered = yield* declared.value(query as unknown as AnyQuery, params)
		if (Option.isNone(answered)) return yield* Effect.fail(new QueryUnserved({ query: query.name }))
		const { value, checkpoint } = answered.value
		const position = Option.match(decodePosition(head), {
			onNone: () => sequencePosition(checkpoint),
			onSome: (envelope) => encodePosition({ ...envelope, seq: checkpoint }),
		})
		if (options?.after !== undefined) yield* Effect.fromResult(positionAtOrBefore(options.after.position, position))
		yield* Effect.annotateCurrentSpan("query.engine", "declared")
		return { value: value as AnswerOf<Q>, position }
	})

// ============================================================================
// The shadow read (Q07b)
// ============================================================================

/**
 * In context, `run` reads in the shadow: by its engine and by the reference fold, compared.
 *
 * @since 0.1.0
 * @public
 */
export class ShadowRead extends Context.Service<ShadowRead, { readonly _tag: "ShadowRead" }>()("causalog/Queries/ShadowRead") {}

/**
 * The shadow read, for tests (`queries.md` §11): under this layer `run` answers by its engine (the reducers' SQL, a
 * query's accelerator, a warm table or a fold cache) and by the reference fold at the same frontier, and dies with
 * {@link ShadowReadDiffered} naming the query and both answers when they differ (`Equal.equals`); a query whose
 * sources are not its template filled in dies naming it (`Query.template`). Each run reads
 * twice, so it is never on by default: production trusts the engine.
 *
 * **Example** (Checking a query's engine against the reference fold)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Actor, Commands, Queries } from "causalog"
 * import { Memory } from "causalog/memory"
 * import { BookAdded, LoansOfBook, library } from "./library.js"
 *
 * const program = Effect.gen(function* () {
 *   const book = (yield* Commands.run(BookAdded, { title: "Emma", isbn: "978-0141439587" })).ids.bookAdded
 *   // Under the shadow layer, this run dies if its engine and the reference fold disagree.
 *   const { value } = yield* Queries.run(LoansOfBook, { book }).pipe(Effect.provide(Queries.shadow()))
 *   return value
 * })
 *
 * Effect.runPromise(program.pipe(Actor.provide(Actor.test()), Effect.provide(Memory.layer(library)))).then(console.log)
 * // []
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const shadow = (): Layer.Layer<ShadowRead> => Layer.succeed(ShadowRead, { _tag: "ShadowRead" })

/**
 * Dies when the query has a template and its sources' filter for `params` is not the template filled in with them:
 * the sources branch on something the slots cannot see (`===`, `typeof`, a test of truth), so the template read
 * without parameters is one branch only.
 */
const sourcesAgree = <Q extends Query<string, never, unknown, any>>(query: Q, params: ParamsOf<Q>) =>
	Effect.suspend(() => {
		const template = query.template as FilterExpr<AnyRegistry> | undefined
		return template === undefined ||
			sameFilter((query.sources as (p: ParamsOf<Q>) => unknown)(params), () => fill(query.name, template, params))
			? Effect.void
			: Effect.die(new Error(`Query "${query.name}": its sources differ from their template`))
	})

const sourcesOf = <Q extends Query<string, never, unknown, any>>(store: Reader, query: Q, params: ParamsOf<Q>) =>
	(query.sources as (p: ParamsOf<Q>) => Parameters<typeof store.query>[0])(params)

/** The query's sources read with `bounds`, as a stream. */
const read = <Q extends Query<string, never, unknown, any>>(
	store: Reader,
	query: Q,
	params: ParamsOf<Q>,
	bounds: QueryBounds
) => Stream.runCollect(store.query(sourcesOf(store, query, params), bounds))

/**
 * Fails with `QueryBoundExceeded` when an answer read more than `bound` events: the events explain or the reference
 * fold read, the count SQL took of the sources up to the frontier, or a fold cache's read from scratch.
 */
const withinBound = (
	query: { readonly name: string },
	bound: QueryBound | undefined,
	read: number
): Effect.Effect<void, QueryBoundExceeded> =>
	bound === undefined || read <= bound.events
		? Effect.void
		: Effect.fail(new QueryBoundExceeded({ query: query.name, bound: bound.events }))

/**
 * The answer as of `frontier`: the sources up to it, folded in `(occurredAt, id)` order. `check` sees how many
 * events were read before the fold runs (`run`'s bound).
 */
const foldAt = <Q extends Query<string, never, unknown, any>, E = never>(
	store: Reader,
	query: Q,
	params: ParamsOf<Q>,
	frontier: Position,
	check: (read: number) => Effect.Effect<void, E> = () => Effect.void
): Effect.Effect<Answer<AnswerOf<Q>>, ReadFailure | PositionFromAnotherInstance | E> =>
	Effect.gen(function* () {
		const fold = query.fold as Fold<AnswerOf<Q>, never>
		const events = inOrder(yield* read(store, query, params, { upTo: frontier }))
		yield* check(events.length)
		const context = yield* contextFor(store, fold, events)
		return { value: fold.run(events as never, context), position: frontier }
	})

/**
 * Options of `watch`.
 *
 * @since 0.1.0
 * @public
 */
export interface WatchOptions {
	/**
	 * Read-your-writes: every answer includes the events the token names. A
	 * token past the store's head fails with `PositionAhead`, and one from
	 * another store instance with `PositionFromAnotherInstance`, at once (on
	 * one store the head is at or past every position it issued). A query read
	 * from a declared projector's tables, whose `PositionAhead` can name its
	 * checkpoint instead, is not watched.
	 */
	readonly after?: CommitToken
	/**
	 * Resume: the position of the last answer the caller holds (a Server-Sent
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
 * stream does not end on its own; interrupt it to stop watching. Parameters
 * that do not fit the query's schema fail the stream with `InputInvalid`.
 * A query read from a declared projector's tables is not watched: `watch`
 * dies on one (run it with {@link run}).
 *
 * **Example** (Watching a book until it is lent)
 *
 * ```ts
 * import { Effect, Stream } from "effect"
 * import { Actor, Commands, Queries } from "causalog"
 * import { Memory } from "causalog/memory"
 * import { BookAdded, EverLoaned, LoanBook, library, MemberRegistered } from "./library.js"
 *
 * const program = Effect.gen(function* () {
 *   const book = (yield* Commands.run(BookAdded, { title: "Emma", isbn: "978-0141439587" })).ids.bookAdded
 *   const member = (yield* Commands.run(MemberRegistered, { name: "Mary" })).ids.memberRegistered
 *   const lend = Commands.run(LoanBook, { book, member, day: "2026-12-14" }).pipe(Effect.asVoid)
 *   const answers = yield* Queries.watch(EverLoaned, { book }).pipe(
 *     // Once the first answer is in, lend the book: the next answer sees the loan.
 *     Stream.tap(({ value }) => (value ? Effect.void : lend)),
 *     Stream.take(2),
 *     Stream.runCollect
 *   )
 *   return answers.map(({ value }) => value)
 * })
 *
 * // One store: the stream watches the store the commands append to.
 * Effect.runPromise(program.pipe(Actor.provide(Actor.test()), Effect.provide(Memory.layer(library)))).then(console.log)
 * // [ false, true ]
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const watch = <Q extends Query<string, never, unknown, any>>(
	query: Q,
	input: ParamsOf<Q>,
	options?: WatchOptions
): Stream.Stream<
	Answer<AnswerOf<Q>>,
	ReadFailure | PositionFromAnotherInstance | PositionAhead | InputInvalid,
	EventStoreReader
> =>
	Stream.unwrap(
		Effect.gen(function* () {
			if (query.declared !== undefined)
				return yield* Effect.die(
					new Error(`Queries.watch: "${query.name}" is read from a declared projector's tables; run it with Queries.run`)
				)
			const params = (yield* checkParams(query, input)) as ParamsOf<Q>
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
 *
 * @since 0.1.0
 * @public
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

/**
 * The fold's answer at `frontier` through the cache: advanced from its entry, or folded afresh. `check` sees how
 * many events a fold from scratch read (`run`'s bound); an advance is not checked.
 */
const cachedFold = <A, E, E2 = never>(
	cache: FoldCacheShape,
	key: string,
	incremental: Incremental<A, never>,
	frontier: Position,
	read: (
		from: Position | undefined
	) => Effect.Effect<{ readonly events: Iterable<Ordered>; readonly context: FoldContext }, E>,
	check: (read: number) => Effect.Effect<void, E2> = () => Effect.void
): Effect.Effect<A, E | E2> =>
	Effect.gen(function* () {
		const advance = (state: unknown, { events, context }: { readonly events: Iterable<Ordered>; readonly context: FoldContext }) =>
			incremental.advance(state, inOrder(events as Iterable<never>), context)
		const fresh = Effect.flatMap(read(undefined), (read) =>
			Effect.andThen(
				check([...read.events].length),
				// From the empty state every fold advances.
				Effect.sync(() => Option.getOrThrow(advance(incremental.empty(), read)))
			)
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

// ============================================================================
// Reducers: plans and contexts (QL03a)
// ============================================================================

const plans = new WeakMap<AnyQuery, Option.Option<ReducerPlan>>()
const countPlans = new WeakMap<object, ReducerPlan>()

/** The SQL plan that counts every source event (`count()`), once per registry: what a SQL answer's bound counts. */
const countPlanOf = (registry: AnyQuery["registry"]): ReducerPlan => {
	let planned = countPlans.get(registry)
	if (planned === undefined) {
		planned = Option.getOrThrow(planReducers({ _tag: "Count" }, registry))
		countPlans.set(registry, planned)
	}
	return planned
}

/** The SQL plan of a query whose fold is a reducer, once per query value; `None` for other folds. */
const planOf = (query: AnyQuery): Option.Option<ReducerPlan> => {
	let planned = plans.get(query)
	if (planned === undefined) {
		const fold = query.fold as Fold<unknown, never>
		planned =
			fold.spec === undefined || fold.spec._tag === "List" || tripleOf(fold as never) === undefined
				? Option.none()
				: planReducers(fold.spec, query.registry)
		plans.set(query, planned)
	}
	return planned
}

/**
 * The fold's context for `events`: when its spec has `groupBy` paths longer than one backlink, the events those
 * paths pass through, read by id (a missing one is left out: the fold then reports the key unresolved).
 */
const contextFor = (
	store: EventStoreReaderShape,
	fold: Fold<unknown, never>,
	events: Iterable<Ordered>
): Effect.Effect<FoldContext, ReadFailure> => {
	const paths = groupPaths(fold.spec).filter(({ path }) => path.includes("."))
	if (paths.length === 0) return Effect.succeed({})
	const known = new Map<string, ReducerEvent | undefined>()
	const fetch = (id: string): Effect.Effect<ReducerEvent | undefined, ReadFailure> =>
		known.has(id)
			? Effect.succeed(known.get(id))
			: store.findById(id).pipe(
					Effect.map((event) => Option.getOrUndefined(event) as unknown as ReducerEvent | undefined),
					Effect.tap((event) => Effect.sync(() => known.set(id, event)))
				)
	const byTag = new Map<string, Array<ReadonlyArray<string>>>()
	for (const { tag, path } of paths) byTag.set(tag, [...(byTag.get(tag) ?? []), path.split(".")])
	const walk = (event: ReducerEvent, steps: ReadonlyArray<string>): Effect.Effect<void, ReadFailure> => {
		if (steps.length <= 1) return Effect.void
		const id = (event.backlinks as Record<string, unknown>)[steps[0]!]
		if (typeof id !== "string") return Effect.void
		return Effect.flatMap(fetch(id), (parent) => (parent === undefined ? Effect.void : walk(parent, steps.slice(1))))
	}
	return Effect.as(
		Effect.forEach(
			[...events] as unknown as ReadonlyArray<ReducerEvent>,
			(event) => Effect.forEach(byTag.get(event.tag) ?? [], (steps) => walk(event, steps), { discard: true }),
			{ discard: true }
		),
		{ lookup: (id: string) => known.get(id) }
	)
}
