/**
 * Not exported by any published entry point (DR-15): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 * @module
 */
import * as SqlClient from "effect/sql/SqlClient"
import { Sequenced } from "../../causalog/src/StoreCapabilities.js"
import {
	Cause,
	Chunk,
	Clock,
	Data,
	DateTime,
	Duration,
	Effect,
	Exit,
	Fiber,
	HashMap,
	Match,
	Metric,
	Option,
	pipe,
	Predicate,
	Queue,
	Ref,
	Schema,
	Stream,
	SubscriptionRef,
} from "effect"
import * as Arr from "effect/Array"
import type * as SqlError from "effect/sql/SqlError"
import type * as Statement from "effect/sql/Statement"
import type { Context, Scope } from "effect"

import { ownPositions, sequencePosition, sequenceRange, sequenceOf } from "../../causalog/src/Position.js"
import { or } from "../../causalog/src/Filter.js"
import { EventStoreReader, UndecodableEvent } from "../../causalog/src/EventStore.js"
import type { StorageFailure } from "../../causalog/src/StoreErrors.js"
import type { SealedEventRegistry } from "../../causalog/src/EventRegistry.js"
import { makeLineageEventFilter } from "../../causalog/src/LineageEventFilter.js"
import { runWhileLeased } from "./Lease.js"
import type { ProjectorLeaseLostError } from "../../projection/src/LeaseLost.js"
import type { EventNotFoundError } from "../../causalog/src/StoreErrors.js"
import type { Summary as UndecodableSummary } from "./Undecodable.js"
import { isTransientError, retryTransient } from "../../causalog/src/TransientError.js"
import * as CatchUp from "./CatchUp.js"
import type { CatchUpUnit } from "./CatchUp.js"
import {
	advanceCheckpointMeasuredStatement,
	advanceCheckpointMeasuredWritten,
	advanceCheckpointStatement,
	advanceCheckpointWritten,
	claimCheckpointEpoch,
	idleAdvance,
	markFreshness,
	notifyAdvancedStatement,
	readCheckpoint,
} from "./Checkpoint.js"
import { combine } from "../../projection/src/Combine.js"
import { leaseKey as makeLeaseKey } from "./ProjectionLocks.js"
import { readRangeOf } from "../../projection/src/ReadRange.js"
import * as Consumer from "./Consumer.js"
import * as Declaration from "./Declaration.js"
import type { DeclarationItem, ProjectorDeclaration, TableModel } from "./Declaration.js"
import type { DeclarationDriftError } from "./Diff.js"
import { executeBatch, render } from "./Emit.js"
import { quoteIdent } from "../../projection/src/SqlText.js"
import type { BatchRows, Carrier, Rendered, StatementResult } from "./Emit.js"
import type { Batch, Intent, Segment } from "./SqlIntent.js"
import * as Lint from "./Lint.js"
import * as SmartTags from "./postgraphile/SmartTags.js"
import type { LintOptions } from "./Lint.js"
import * as Lookup from "./Lookup.js"
import type { AnyEvent } from "./Lookup.js"
import * as Feed from "./Feed.js"
import { toRecord } from "../../projection/src/Freshness.js"
import type { Freshness } from "../../projection/src/Freshness.js"
import type { DdlParseError } from "../../projection/src/Ast.js"
import { modelHash, runSetup } from "./Setup.js"
import type { Escape, Migration, SetupOutcome } from "./Setup.js"
import * as Undecodable from "./Undecodable.js"

/** How far a lane catching up may grow its batch (× its own size). */
const CATCH_UP_GROWTH = 4

// ============================================================================
// Spec
// ============================================================================

export interface HandlerContext {
	readonly lookup: Lookup.Lookup
	readonly schema: string
	/** For building `raw` statements only; the runtime runs them in the batch's transaction. */
	readonly sql: SqlClient.SqlClient
}

/** A handler's writes, as intents; it may read the event DAG (`backlinks.x.fetch`) through the store. */
export type Handler = (
	event: AnyEvent,
	ctx: HandlerContext
) => Effect.Effect<ReadonlyArray<Intent>, unknown, EventStoreReader>

export interface HandlerSpec {
	readonly run: Handler
	/** Flush the batch before this handler and run it alone, in its own transaction. */
	readonly sequential?: boolean
	/**
	 * Events of this tag arrive in sync bursts (freshness SLA §2.2): a batch
	 * mostly of bulk tags takes its transaction permit one priority lower.
	 */
	readonly bulk?: boolean
}

export interface RuntimeSpec {
	readonly id: string
	readonly name: string
	readonly description?: string
	readonly schema: string
	readonly registry: SealedEventRegistry
	readonly declaration: ReadonlyArray<DeclarationItem>
	/** One handler per subscribed tag. */
	readonly handlers: Readonly<Record<string, HandlerSpec>>
	/** Events per batch, and per read while catching up. Default 1,000. */
	readonly batchSize?: number
	/** How often an idle lane reads the store's safe frontier. Default 1 second. */
	readonly idleTick?: Duration.Input
	/** Force an emission carrier (benchmarks). */
	readonly carrier?: Carrier
	/** `.version(n)`: a bump truncates the declared tables and replays from 0. Default 0. */
	readonly version?: number
	/** `.escape(name, run)`: setup steps outside the declaration, run before the diff, hashed by name. */
	readonly escapes?: ReadonlyArray<Escape>
	/** `.migration(from, sql)`: run inside the setup when upgrading from `from`. */
	readonly migrations?: ReadonlyArray<Migration>
	/**
	 * The PostGraphile layer (`postgraphile/SmartTags.ts`): the smart tags of
	 * the declared relations, rendered into their comments, with the
	 * bookkeeping tables `@omit`. Without it, the comments are plain. The
	 * builder always gives one.
	 */
	readonly smartTags?: SmartTags.Layer
	/**
	 * Lint options. `schema` is the schema the declaration's own smart tags
	 * name (the projector's home schema, kept when the harness rebinds it to a
	 * scratch schema); it defaults to `schema`.
	 */
	readonly lint?: LintOptions
	/** Fields of an event (e.g. its org), merged over a batch onto its span and its log line. */
	readonly wideEventContext?: (
		event: AnyEvent
	) => Effect.Effect<Record<string, unknown>, unknown, EventStoreReader>
	/**
	 * The latency requirement (`.freshness(…)`, freshness SLA §2): on the shared
	 * feed it sets the linger, the batch cap and the permits' priority, and the
	 * tenure measures against it. Hashed into the setup (a change re-runs the
	 * setup, never a replay).
	 */
	readonly freshness?: Freshness
	/**
	 * The work its batches defer (analytics projector performance §5 L4: a
	 * composed projector's whole-network recomputes), run once its lane has
	 * caught up: in a transaction with `search_path` set, after a drain's
	 * steps (`CatchUpUnit.settle`), at the end of `runUntilCaughtUp`, and on
	 * the runner when its lane goes idle after a batch. What is due must be in
	 * the projector's tables (a crash before the settle leaves it there).
	 */
	readonly settle?: Effect.Effect<unknown, unknown, SqlClient.SqlClient>
}

/** Where a projector is in its life, for the runner's page (P0.9). */
export type RuntimePhase =
	| "starting"
	| "standby"
	| "setup"
	| "replaying"
	| "live"
	| "stopped"
	| "error"

export interface RuntimeStatus {
	readonly phase: RuntimePhase
	/** The last setup this process ran (or skipped). */
	readonly setup: Option.Option<SetupOutcome>
	/** While replaying: the sequence the replay ends at. */
	readonly replayUntil: Option.Option<number>
}

// ============================================================================
// Errors
// ============================================================================

/** The event a bisected batch isolated: its handler or its writes fail on their own. */
export class ProjectorPoisonError extends Data.TaggedError("ProjectorPoisonError")<{
	readonly projectorId: string
	readonly seq: number
	readonly tag: string
	readonly eventId: string
	readonly cause: unknown
}> {}

/** The declaration has statements that cannot be read (`NOT_A_CREATE`). */
export class DeclarationError extends Data.TaggedError("DeclarationError")<{
	readonly projectorId: string
	readonly detail: string
}> {}

/** A batch attempt failed for a reason other than a fence. */
class BatchFailed extends Data.TaggedError("BatchFailed")<{ readonly cause: unknown }> {}

// ============================================================================
// The built runtime
// ============================================================================

export interface Tenure {
	readonly epoch: number
	readonly checkpoint: Effect.Effect<number>
	/**
	 * Processes events (in sequence order) through segmentation, batching and
	 * bisection; an unreadable row the store reported is skipped and recorded
	 * in its place.
	 */
	readonly process: (
		items: ReadonlyArray<LaneItem>
	) => Effect.Effect<void, ProjectorLeaseLostError | ProjectorPoisonError>
	/**
	 * Runs the spec's `settle` (its deferred work) in one transaction; nothing
	 * without one.
	 */
	readonly settle: Effect.Effect<void, unknown>
	/** Advances the checkpoint without processing (the idle step, without its checks). */
	readonly advanceTo: (
		seq: number
	) => Effect.Effect<void, ProjectorLeaseLostError | SqlError.SqlError>
}

/** What the shared feed's lane gives a tenure to measure freshness with (freshness SLA §3.5). */
interface Measure {
	/** persisted_at (ms) of the first event of the tags still to apply once `seq` is committed; null when none. */
	readonly pendingAfter: (seq: number) => Effect.Effect<number | null>
	/** A batch committed at the database's `committedAtMs`. */
	readonly onCommitted: (
		events: ReadonlyArray<AnyEvent>,
		committedAtMs: number
	) => Effect.Effect<void>
}

export type SetupError =
	| DeclarationError
	| DeclarationDriftError
	| DdlParseError
	| StorageFailure

/** The last handler error of a projector. */
export interface ProjectorLastError {
	readonly message: string
	readonly stack: string
	readonly eventTag: string
	readonly eventSeq: number
	readonly occurredAt: string
}

/** A built projector: its metadata, its run, its steps, and what it reports while running. */
export interface BuiltRuntimeProjector<
	Id extends string = string,
> {
	/** Unique identifier for this projector */
	readonly id: Id
	/** Human-readable name */
	readonly name: string
	/** Description of what this projector does */
	readonly description: string
	/** Event types this projector subscribes to */
	readonly eventTags: readonly string[]

	/** Execute the projector (subscribes to events and projects them) */
	readonly execute: Effect.Effect<
		void,
		SqlError.SqlError | StorageFailure | EventNotFoundError | ProjectorLeaseLostError,
		EventStoreReader | Sequenced | SqlClient.SqlClient
	>

	/** Metrics exported by this projector */
	readonly metrics: {
		/** Counter for total events processed */
		readonly eventsProcessed: Metric.Counter<number>
		/** Counter for events that failed to process */
		readonly eventsFailed: Metric.Counter<number>
	}

	/** Get the last handler error, if any. Cleared on next successful handler. */
	readonly getLastError: Effect.Effect<Option.Option<ProjectorLastError>>

	/** The events this process skipped because the store could not decode them. */
	readonly getUndecodable?: Effect.Effect<UndecodableSummary>

	/** Get the current checkpoint (last processed sequence number) */
	readonly getCheckpoint: Effect.Effect<number, SqlError.SqlError, SqlClient.SqlClient>

	/** Get the current lag (difference between latest event and checkpoint) */
	readonly getLag: Effect.Effect<
		number,
		SqlError.SqlError | StorageFailure | EventNotFoundError,
		EventStoreReader | Sequenced | SqlClient.SqlClient
	>

	/**
	 * Push-based stream of checkpoint updates: `null` until the projector has
	 * started, then each checkpoint (a sliding queue of one, so a slow reader
	 * sees the latest). It fails when the run dies.
	 */
	readonly checkpointStream: Stream.Stream<number | null, unknown>

	readonly schema: string
	readonly declarationItems: ReadonlyArray<DeclarationItem>
	/** The spec it was built from (the harness rebinds its schema). */
	readonly spec: RuntimeSpec
	readonly version: number
	/** The parsed declaration; fails on a statement that cannot be read. */
	readonly declaration: Effect.Effect<ProjectorDeclaration, DeclarationError>
	readonly status: SubscriptionRef.SubscriptionRef<RuntimeStatus>
	/**
	 * Runs the projector while this process holds its lease, standing by
	 * while another does: setup, then every event of its tags as it comes,
	 * on the shared feed when the process has one, else on its own
	 * subscription. It ends only by failing: a poison event, a broken
	 * declaration, or the subscription's own error when it breaks. The same
	 * effect as `execute`.
	 */
	readonly run: BuiltRuntimeProjector["execute"]
	/**
	 * One step (`catchUp.step`): a bounded transaction that brings the
	 * checkpoint towards `to`, at most `maxEvents` events, under the
	 * projector's lock.
	 */
	readonly step: CatchUpUnit<Id>["step"]
	/** Setup, epoch claim and lookups, without the lease: the tests' and the harness's entry. */
	readonly openTenure: Effect.Effect<
		Tenure,
		SetupError | SqlError.SqlError,
		SqlClient.SqlClient | EventStoreReader | Sequenced | Scope.Scope
	>
	/**
	 * Processes every stored event of the projector's tags after the
	 * checkpoint, reading and committing them `batchSize` at a time, then
	 * advances the checkpoint to the store's head. No lease. Returns the
	 * checkpoint.
	 */
	readonly runUntilCaughtUp: Effect.Effect<
		number,
		| SetupError
		| ProjectorLeaseLostError
		| ProjectorPoisonError
		| SqlError.SqlError
		| StorageFailure,
		SqlClient.SqlClient | EventStoreReader | Sequenced
	>
	/**
	 * The step (inline projections design §5.2): one bounded transaction, no
	 * setup, no epoch, the projector's lock for its duration. Callers provide
	 * the target's `SqlClient`.
	 */
	readonly catchUp: CatchUpUnit<Id>
}

/** Events per batch when the spec gives none. */
const DEFAULT_BATCH_SIZE = 1_000

/**
 * A handler could not read the payload: effect 4's `SchemaError` (v3's
 * `ParseError`; checking v3's tag treated such events as poison instead of
 * skipping them).
 */
const isParseError = (u: unknown) => Schema.isSchemaError(u)

/** A read in the handler (an ancestor's `fetch`) hit a stored row this build cannot decode. */
const isStoredUndecodable = (u: unknown) => Predicate.isTagged(u, "StoredPayloadUndecodable")

/**
 * What a handler's failure on one event means: the one rule the tenure and
 * the step share.
 */
export type HandlerFailure = Data.TaggedEnum<{
	/**
	 * The handler could not read what it needs: its payload (`PAYLOAD`) or a
	 * stored row it fetched (`READ`). The event is recorded in
	 * `projection_undecodable_events` and passed, the checkpoint advances.
	 */
	Skip: { readonly reason: "PAYLOAD" | "READ" }
	/**
	 * A connection, deadlock or serialization failure: not the event's. The
	 * tenure dies (its runner restarts it); the step fails and is rerun.
	 */
	Transient: {}
	/**
	 * The event fails on its own. The tenure stops on it
	 * (`ProjectorPoisonError`); the step fails and rolls back, and the drain
	 * reports the unit `Failed`.
	 */
	Poison: {}
}>
export const HandlerFailure = Data.taggedEnum<HandlerFailure>()

/** Classifies a handler's failure (its squashed cause) on one event. */
export const classifyFailure = (cause: unknown): HandlerFailure =>
	isTransientError(cause)
		? HandlerFailure.Transient()
		: isParseError(cause)
			? HandlerFailure.Skip({ reason: "PAYLOAD" })
			: isStoredUndecodable(cause)
				? HandlerFailure.Skip({ reason: "READ" })
				: HandlerFailure.Poison()

/** The row recorded for an event whose handler could not read it (a {@link HandlerFailure} `Skip`). */
const unreadableOf = (event: AnyEvent, reason: "PAYLOAD" | "READ", cause: unknown) =>
	new UndecodableEvent({
		sequenceNumber: sequenceOf(event),
		eventId: event.id,
		tag: event.tag,
		reason,
		detail: `its handler could not read what it needs: ${messageOf(cause)}`,
	})

/** What the lane takes, in sequence order: an event, or a row the store could not decode. */
export type LaneItem = AnyEvent | UndecodableEvent

const isEvent = (item: LaneItem): item is AnyEvent => !(item instanceof UndecodableEvent)

const messageOf = (u: unknown): string =>
	u instanceof Error
		? u.message
		: Predicate.hasProperty(u, "message") && typeof u.message === "string"
			? u.message
			: String(u)

/** Splits items at sequential handlers and unreadable rows: each is a run of its own. */
const runsOf = <T>(
	events: ReadonlyArray<T>,
	isSequential: (e: T) => boolean
): ReadonlyArray<Arr.NonEmptyReadonlyArray<T>> =>
	Option.match(Arr.head(events), {
		onNone: () => [],
		onSome: (head) => {
			if (isSequential(head)) return [[head], ...runsOf(Arr.drop(events, 1), isSequential)]
			const [run, rest] = Arr.span(events, (e) => !isSequential(e))
			return Arr.isReadonlyArrayNonEmpty(run)
				? [run, ...runsOf(rest, isSequential)]
				: runsOf(rest, isSequential)
		},
	})

export const make = <const Id extends string = string>(
	spec: RuntimeSpec & { readonly id: Id }
): BuiltRuntimeProjector<Id> => {
	const projectorId: Id = spec.id
	const projectorName = spec.name
	const schema = spec.schema
	const leaseKey = makeLeaseKey(schema, projectorId)
	const eventTags = Object.keys(spec.handlers)
	const batchSize = spec.batchSize ?? DEFAULT_BATCH_SIZE
	const idleTick = Duration.fromInputUnsafe(spec.idleTick ?? "1 second")
	const filters = Arr.map(eventTags, (tag) =>
		makeLineageEventFilter(spec.registry, tag, { lineage: {} })
	)
	const isSequential = (e: AnyEvent) => spec.handlers[e.tag]?.sequential === true
	const runsAlone = (item: LaneItem) => !isEvent(item) || isSequential(item)
	const undecodableTracker = Undecodable.makeTracker({ id: projectorId, name: projectorName })

	const labels = { projector_name: projectorName, projector_id: projectorId }
	const tagged = <Input, State>(metric: Metric.Metric<Input, State>) =>
		Metric.withAttributes(metric, labels)
	const metrics = {
		eventsProcessed: tagged(
			Metric.counter("projector_events_processed", {
				description: "Total events processed by projector",
			})
		),
		eventsFailed: tagged(
			Metric.counter("projector_events_failed", {
				description: "Total events that failed processing",
			})
		),
	}
	// Batch shape (events, statements, rows touched, duration) is on the batch's
	// wide event, not a metric: a per-projector histogram each was ~1,300 series
	// nothing alerted on.

	const lastErrorRef = Ref.makeUnsafe<Option.Option<ProjectorLastError>>(Option.none())
	const cpMailbox = Effect.runSync(Queue.sliding<number | null, unknown>(1))

	const version = spec.version ?? 0
	const statusRef = Effect.runSync(
		SubscriptionRef.make<RuntimeStatus>({
			phase: "starting",
			setup: Option.none(),
			replayUntil: Option.none(),
		})
	)
	const setPhase = (phase: RuntimePhase) =>
		SubscriptionRef.update(statusRef, (s) => ({ ...s, phase }))

	const declaration = Effect.cached(Declaration.declare(spec.declaration)).pipe(
		Effect.runSync,
		Effect.flatMap((d) => {
			const lintOptions = { ...spec.lint, schema: spec.lint?.schema ?? schema }
			const findings = [
				...d.problems,
				...Lint.lint(d, lintOptions),
				...(spec.smartTags === undefined ? [] : SmartTags.lint(spec.smartTags, d, lintOptions)),
			]
			return findings.length === 0
				? Effect.succeed(d)
				: Effect.fail(
						new DeclarationError({
							projectorId,
							detail: Arr.map(findings, (p) => `${p.kind} ${p.declaration}: ${p.detail}`).join(
								"; "
							),
						})
					)
		})
	)

	/**
	 * Runs combined segments' statements with `sql`, in order, in as few round
	 * trips as they allow: the rendered statements of consecutive segments go
	 * as one `sql.batch`, with `before` first and `after` last. A segment's
	 * restates read what its statements wrote, and a raw write runs on its
	 * own, so the statements before either are sent first; a restate's
	 * segments are run the same way. The rows of `after` are returned.
	 */
	const runSegmentsWith =
		(tables: HashMap.HashMap<string, TableModel>, sql: SqlClient.SqlClient) =>
		(
			segments: ReadonlyArray<Segment>,
			around: {
				readonly before?: ReadonlyArray<Statement.Statement<unknown>>
				readonly after?: ReadonlyArray<Statement.Statement<unknown>>
			} = {}
		): Effect.Effect<
			{ readonly results: ReadonlyArray<StatementResult>; readonly after: BatchRows },
			unknown,
			SqlClient.SqlClient
		> =>
			Effect.gen(function* () {
				const options = {
					projector: projectorId,
					...(spec.carrier === undefined ? {} : { carrier: spec.carrier }),
				}
				const results: Array<StatementResult> = []
				let queued: Array<Rendered> = []
				let before = around.before ?? []
				/** Sends what is queued, `before` if not yet sent, and `after`, as one batch. */
				const send = (after: ReadonlyArray<Statement.Statement<unknown>>) =>
					Effect.map(executeBatch(queued, { projector: projectorId, before, after }), (sent) => {
						queued = []
						before = []
						results.push(...sent.results)
						return sent.after
					})
				const run = (segment: Segment): Effect.Effect<void, unknown, SqlClient.SqlClient> =>
					pipe(
						Match.value(segment),
						Match.tagsExhaustive({
							Data: (data) =>
								Effect.gen(function* () {
									queued.push(...(yield* Effect.fromResult(render(tables, data.tables, options))))
									if (Chunk.isEmpty(data.restates)) return
									yield* send([])
									const restated = yield* Effect.forEach(data.restates, (r) => r.run({ sql }))
									yield* Effect.forEach(combine(Arr.flatten(restated)), run, { discard: true })
								}),
							Raw: (raw) => Effect.andThen(send([]), raw.raw.sql),
						})
					)
				yield* Effect.forEach(segments, run, { discard: true })
				const after = yield* send(around.after ?? [])
				return { results, after }
			})

	/** The declared tables by name. */
	const tablesOf = (declared: ProjectorDeclaration) =>
		HashMap.fromIterable(
			Arr.map(declared.tables, (t): readonly [string, TableModel] => [t.name, t])
		)

	/**
	 * The tenure, measuring freshness when `measure` is given (the shared feed's
	 * lane, freshness SLA §3.5): the checkpoint write records `advanced_at` and
	 * the oldest pending event, and returns the database's commit time, which
	 * every event of the batch is sampled against.
	 */
	/** The declared setup, gated (`Setup.ts`): the tenure's first act, and the step unit's `setup`. */
	const installSetup = Effect.flatMap(declaration, (declared) =>
		runSetup({
			schema,
			projectorId,
			declaration: declared,
			version,
			escapes: spec.escapes ?? [],
			migrations: spec.migrations ?? [],
			...(spec.smartTags === undefined ? {} : { smartTags: spec.smartTags }),
			...(spec.freshness === undefined ? {} : { freshness: toRecord(spec.freshness) }),
		})
	)

	const openTenureWith = (measure: Option.Option<Measure>) =>
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient
			const store = yield* EventStoreReader
			const sequenced = yield* Sequenced
			const declared = yield* declaration
			yield* setPhase("setup")
			const outcome = yield* installSetup
			const replayUntil = outcome.replay
				? Option.some(yield* sequenced.head.current)
				: Option.none<number>()
			yield* SubscriptionRef.set(statusRef, {
				phase: outcome.replay ? "replaying" : "live",
				setup: Option.some(outcome),
				replayUntil,
			} satisfies RuntimeStatus)
			const claim = yield* claimCheckpointEpoch(schema, projectorId)
			const tables = tablesOf(declared)
			const lookup = yield* Lookup.make(schema, tables)
			const checkpointRef = yield* Ref.make(claim.checkpoint)
			const committedRef = yield* Ref.make(claim.checkpoint)
			const ctx: HandlerContext = { lookup, schema, sql }
			yield* Queue.offer(cpMailbox, claim.checkpoint)

			const advanced = (seq: number) =>
				Effect.all(
					[
						Ref.update(checkpointRef, (cp) => Math.max(cp, seq)),
						Queue.offer(cpMailbox, seq),
						SubscriptionRef.update(
							statusRef,
							(s): RuntimeStatus =>
								s.phase === "replaying" && Option.exists(s.replayUntil, (until) => seq >= until)
									? { ...s, phase: "live", replayUntil: Option.none() }
									: s
						),
					],
					{ discard: true }
				)

			const setSearchPath = sql`SET LOCAL search_path TO ${sql.literal(quoteIdent(schema))}, public`

			const inTransaction = <A, E, R>(body: Effect.Effect<A, E, R>) =>
				sql.withTransaction(setSearchPath.pipe(Effect.andThen(body)))

			const lastCommitAt = yield* Ref.make(Option.none<number>())
			/**
			 * The checkpoint write and the notify, as statements to send in one
			 * batch, and what their rows say: a newer epoch's row fails with
			 * `ProjectorLeaseLostError`, which rolls the transaction back.
			 */
			const checkpointStatements = (seq: number) => {
				const advance = { schema, projectorId, leaseKey, epoch: claim.epoch, sequenceNumber: seq }
				const notify = notifyAdvancedStatement(sql, schema, seq)
				return Option.match(measure, {
					onNone: () =>
						Effect.succeed({
							statements: [advanceCheckpointStatement(sql, advance), notify],
							written: (rows: BatchRows) => advanceCheckpointWritten(advance)(rows[0] ?? []),
						}),
					onSome: (m) =>
						Effect.map(m.pendingAfter(seq), (oldest) => ({
							statements: [
								advanceCheckpointMeasuredStatement(sql, {
									...advance,
									oldestPendingPersistedAtMs: oldest,
								}),
								notify,
							],
							written: (rows: BatchRows) =>
								Effect.flatMap(advanceCheckpointMeasuredWritten(advance)(rows[0] ?? []), (at) =>
									Ref.set(lastCommitAt, Option.some(at))
								),
						})),
				})
			}

			/** The checkpoint write and the notify, one round trip, in the caller's transaction. */
			const checkpointWrite = (seq: number) =>
				Effect.flatMap(checkpointStatements(seq), (checkpoint) =>
					Effect.flatMap(sql.batch(checkpoint.statements), checkpoint.written)
				)

			// The checkpoint's statements name their schema: no search_path to set.
			const advanceTo = (seq: number) =>
				sql.withTransaction(checkpointWrite(seq)).pipe(Effect.andThen(advanced(seq)))

			const runSegments = runSegmentsWith(tables, sql)

			/**
			 * A batch's commit: `SET LOCAL search_path`, its statements, the
			 * checkpoint write and the notify as one `sql.batch` in the
			 * transaction (`BEGIN`, the batch, `COMMIT`), unless a restate or a
			 * raw write splits it.
			 */
			const commit = (batch: Batch, lastSeq: number) =>
				sql.withTransaction(
					Effect.gen(function* () {
						const checkpoint = yield* checkpointStatements(lastSeq)
						const sent = yield* runSegments(batch, {
							before: [setSearchPath],
							after: checkpoint.statements,
						}).pipe(Effect.mapError((cause) => new BatchFailed({ cause })))
						yield* checkpoint.written(sent.after)
						return sent.results
					})
				).pipe(Effect.catchTag("SqlError", (cause) => Effect.fail(new BatchFailed({ cause }))))

			/**
			 * The projector's context fields over the batch (e.g. `org.id`), once
			 * per event: a field with one value across the batch is set as it is, one
			 * with several as the list of its distinct values. A failing lookup is
			 * skipped.
			 */
			const batchContext = (events: ReadonlyArray<AnyEvent>) =>
				Option.match(Option.fromNullishOr(spec.wideEventContext), {
					onNone: () => Effect.succeed<Record<string, unknown>>({}),
					onSome: (context) =>
						Effect.forEach(events, (e) => context(e).pipe(Effect.orElseSucceed(() => ({})))).pipe(
							Effect.map((all) =>
								Object.fromEntries(
									Arr.map(
										Object.entries(
											Arr.groupBy(
												Arr.flatMap(all, (fields) => Object.entries(fields)),
												([key]) => key
											)
										),
										([key, pairs]) => {
											const values = Arr.dedupeWith(
												Arr.map(pairs, ([, v]) => v),
												(a, b) => a === b
											)
											return [key, values.length === 1 ? values[0] : values] as const
										}
									)
								)
							),
							Effect.provideService(EventStoreReader, store)
						),
				})

			const attempt = (events: Arr.NonEmptyReadonlyArray<AnyEvent>) =>
				Effect.gen(function* () {
					const start = yield* Clock.currentTimeMillis
					// Each handler's outcome is captured (Effect.exit) so none fails inside the
					// batched forEach: on effect 3.21 a failure there that is not the last
					// element never completes the forEach.
					const exits = yield* Effect.forEach(
						events,
						(event) =>
							Effect.exit(
								Option.match(Option.fromNullishOr(spec.handlers[event.tag]), {
									onNone: () => Effect.succeed<ReadonlyArray<Intent>>([]),
									onSome: (h) => Effect.provideService(h.run(event, ctx), EventStoreReader, store),
								})
							),
						{ concurrency: "unbounded" }
					)
					const intents = yield* Option.match(Arr.findFirst(exits, Exit.isFailure), {
						onNone: () =>
							Effect.succeed(
								Arr.flatMap(exits, (exit) => (Exit.isSuccess(exit) ? exit.value : []))
							),
						onSome: (failed) => Effect.fail(new BatchFailed({ cause: Cause.squash(failed.cause) })),
					})
					const last = Arr.lastNonEmpty(events)
					const context = yield* batchContext(events)
					const results = yield* commit(combine(intents), sequenceOf(last))
					yield* Ref.set(committedRef, sequenceOf(last))
					yield* advanced(sequenceOf(last))
					yield* Option.match(measure, {
						onNone: () => Effect.void,
						onSome: (m) =>
							Effect.flatMap(Ref.get(lastCommitAt), (at) =>
								Option.match(at, {
									onNone: () => Effect.void,
									onSome: (t) => m.onCommitted(events, t),
								})
							),
					})
					const elapsed = (yield* Clock.currentTimeMillis) - start
					const touched = Arr.reduce(results, 0, (n, r) => n + r.touched)
					yield* Effect.all(
						[
							Metric.update(metrics.eventsProcessed, events.length),
							Ref.set(lastErrorRef, Option.none()),
						],
						{ discard: true }
					)
					const fields = {
						...context,
						"batch.events": events.length,
						"batch.first_seq": sequenceOf(events[0]),
						"batch.last_seq": sequenceOf(last),
						"batch.statements": results.length,
						"batch.rows_touched": touched,
						"batch.duration_ms": elapsed,
					}
					yield* Effect.annotateCurrentSpan(fields)
					yield* Effect.logDebug(`Projector ${projectorName}: batch committed`, {
						...fields,
						"batch.tags": Object.fromEntries(
							Arr.map(Object.entries(Arr.groupBy(events, (e) => e.tag)), ([tag, es]) => [
								tag,
								es.length,
							])
						),
					})
				}).pipe(
					Effect.withSpan("projector.batch", {
						attributes: { "projector.id": projectorId, "projector.schema": schema },
					})
				)

			const poison = (event: AnyEvent, cause: unknown) =>
				Effect.gen(function* () {
					const now = yield* DateTime.now
					yield* Metric.update(metrics.eventsFailed, 1)
					yield* Ref.set(
						lastErrorRef,
						Option.some({
							message: messageOf(cause),
							stack: cause instanceof Error ? (cause.stack ?? "") : "",
							eventTag: event.tag,
							eventSeq: sequenceOf(event),
							occurredAt: DateTime.formatIso(now),
						})
					)
					yield* Effect.logError(
						`Projector ${projectorName}: event ${event.tag} seq=${sequenceOf(event)} fails on its own; stopping`,
						cause
					)
					return yield* Effect.fail(
						new ProjectorPoisonError({
							projectorId,
							seq: sequenceOf(event),
							tag: event.tag,
							eventId: event.id,
							cause,
						})
					)
				})

			/**
			 * Skips a row that cannot be read: records it and advances the checkpoint
			 * past it in one transaction, then says so (log, metric, metadata).
			 */
			const skipUndecodable = (undecodable: UndecodableEvent, action: string) =>
				Effect.gen(function* () {
					yield* Undecodable.ensureTable(schema, { postgraphile: spec.smartTags !== undefined })
					yield* inTransaction(
						Undecodable.record(schema, projectorId, undecodable).pipe(
							Effect.andThen(checkpointWrite(undecodable.sequenceNumber))
						)
					)
					yield* Ref.set(committedRef, undecodable.sequenceNumber)
					yield* advanced(undecodable.sequenceNumber)
					yield* Metric.update(metrics.eventsFailed, 1)
					yield* undecodableTracker.note(undecodable, action)
				}).pipe(Effect.catchTag("SqlError", Effect.die))

			const isolated = (event: AnyEvent, cause: unknown, failure: HandlerFailure) =>
				HandlerFailure.$is("Skip")(failure)
					? skipUndecodable(
							unreadableOf(event, failure.reason, cause),
							"handler skipped, checkpoint advanced past it"
						)
					: poison(event, cause)

			const settle = (
				events: Arr.NonEmptyReadonlyArray<AnyEvent>
			): Effect.Effect<void, ProjectorLeaseLostError | ProjectorPoisonError, SqlClient.SqlClient> =>
				attempt(events).pipe(
					Effect.catchTag("BatchFailed", (failure) => {
						const kind = classifyFailure(failure.cause)
						if (HandlerFailure.$is("Transient")(kind)) return Effect.die(failure.cause)
						if (events.length === 1) return isolated(events[0], failure.cause, kind)
						const [left, right] = Arr.splitAt(events, Math.ceil(events.length / 2))
						return Effect.andThen(
							Arr.isReadonlyArrayNonEmpty(left) ? settle(left) : Effect.void,
							Arr.isReadonlyArrayNonEmpty(right) ? settle(right) : Effect.void
						)
					})
				)

			const settleRun = (run: Arr.NonEmptyReadonlyArray<LaneItem>) => {
				const head = run[0]
				if (!isEvent(head)) return skipUndecodable(head, "checkpoint advanced past it")
				const events = Arr.filter(run, isEvent)
				return Arr.isReadonlyArrayNonEmpty(events) ? settle(events) : Effect.void
			}

			const process = (items: ReadonlyArray<LaneItem>) =>
				Effect.flatMap(Ref.get(committedRef), (committed) =>
					Effect.forEach(
						runsOf(
							Arr.filter(items, (e) => sequenceOf(e) > committed),
							runsAlone
						),
						settleRun,
						{ discard: true }
					)
				)

			const settleDeferred = Option.match(Option.fromNullishOr(spec.settle), {
				onNone: () => Effect.void,
				onSome: (body) =>
					inTransaction(body).pipe(
						Effect.asVoid,
						Effect.withSpan("projector.settle", { attributes: { "projector.id": projectorId } })
					),
			})

			return {
				epoch: claim.epoch,
				checkpoint: Ref.get(checkpointRef),
				settle: Effect.provideService(settleDeferred, SqlClient.SqlClient, sql),
				process: (items) => Effect.provideService(process(items), SqlClient.SqlClient, sql),
				advanceTo: (seq) =>
					Effect.provideService(Effect.asVoid(advanceTo(seq)), SqlClient.SqlClient, sql),
			} satisfies Tenure
		})

	const openTenure: BuiltRuntimeProjector["openTenure"] = openTenureWith(Option.none())

	/**
	 * Every stored event of the tags in `(checkpoint, head]`, and every row of
	 * them the store could not decode, read and processed `batchSize` at a
	 * time (`ReadRange.ts`), then the idle advance to the head.
	 */
	const runUntilCaughtUp: BuiltRuntimeProjector["runUntilCaughtUp"] = Effect.scoped(
		Effect.gen(function* () {
			const sequenced = yield* Sequenced
			const readRange = readRangeOf(yield* EventStoreReader, sequenced)
			const tenure = yield* openTenure
			const head = yield* sequenced.head.current
			let after = yield* tenure.checkpoint
			while (after < head) {
				const read = yield* readRange({ after, upTo: head, tags: eventTags, limit: batchSize })
				yield* tenure.process(Arr.map(read.items, (r) => r.item as LaneItem))
				after = read.complete
			}
			yield* idleAdvance({
				projector: projectorName,
				sequenced,
				checkpoint: yield* tenure.checkpoint,
				to: head,
				advance: tenure.advanceTo,
			})
			// What the batches deferred: once, now that it is caught up.
			yield* Effect.orDie(tenure.settle)
			return yield* tenure.checkpoint
		})
	)

	/** The subscription lane's idle advance: to the head, when nothing of its tags lies below it. */
	const idleStep = (tenure: Tenure) =>
		Effect.gen(function* () {
			const store = yield* EventStoreReader
			const sequenced = yield* Sequenced
			yield* idleAdvance({
				projector: projectorName,
				sequenced,
				checkpoint: yield* tenure.checkpoint,
				to: yield* sequenced.head.current,
				pending: (after, upTo) => ownPositions(store.count(or(...filters), sequenceRange({ after, upTo }))),
				advance: tenure.advanceTo,
			})
		})

	/**
	 * The runner's settle: when the lane is idle after batches (`unsettled`
	 * set by every processed batch, and at start for what a crash left due).
	 * A failure is logged and left due until the next batch: the lane goes on.
	 */
	const settleWhenIdle = (tenure: Tenure, unsettled: Ref.Ref<boolean>) =>
		Option.isNone(Option.fromNullishOr(spec.settle))
			? Effect.void
			: Effect.flatMap(Ref.getAndSet(unsettled, false), (due) =>
					due
						? tenure.settle.pipe(
								Effect.catchCause((cause) =>
									Effect.logError(`Projector ${projectorName}: settle failed`, cause)
								)
							)
						: Effect.void
				)

	const runLeased = Effect.scoped(
		Effect.gen(function* () {
			const store = yield* EventStoreReader
			const tenure = yield* openTenure
			const start = yield* tenure.checkpoint
			yield* Effect.logInfo(
				`Projector ${projectorName}: started (${eventTags.length} event tags, checkpoint=${start}, epoch=${tenure.epoch}, batch=${batchSize})`
			)
			const queue = yield* Queue.unbounded<LaneItem>()
			// A row that does not decode is reported in stream order and queued
			// like an event, so its skip waits for the events before it.
			const subscription = yield* store.subscribe(or(...filters), {
				from: sequencePosition(start),
				onUndecodable: (undecodable) => Effect.asVoid(Queue.offer(queue, undecodable)),
			})
			// The producer is joined below: when the subscription breaks, the lane
			// ends with its error instead of idling on a queue nothing fills.
			const producer = yield* subscription.pipe(
				Stream.runForEach((delivered) => Queue.offer(queue, delivered.event as AnyEvent)),
				Effect.forkScoped
			)
			// The apply latency is measured on this path too, for the comparison.
			const latency = Consumer.applyLatencyOf(projectorId)
			const unsettled = yield* Ref.make(true)
			const processed = (items: ReadonlyArray<LaneItem>) =>
				Effect.andThen(tenure.process(items), Consumer.recordApplied(latency, items)).pipe(
					Effect.andThen(Ref.set(unsettled, true))
				)
			const step = Effect.gen(function* () {
				const ready = yield* Queue.takeBetween(queue, 0, batchSize)
				if (Arr.isReadonlyArrayNonEmpty(ready)) return yield* processed(ready)
				const next = yield* Effect.race(
					Effect.map(Queue.take(queue), Option.some),
					Effect.as(Effect.sleep(idleTick), Option.none<LaneItem>())
				)
				return yield* Option.match(next, {
					onNone: () => Effect.andThen(settleWhenIdle(tenure, unsettled), idleStep(tenure)),
					onSome: (first) =>
						Effect.flatMap(Queue.takeBetween(queue, 0, batchSize - 1), (rest) =>
							processed([first, ...rest])
						),
				})
			})
			return yield* Effect.raceFirst(
				Effect.forever(step),
				Effect.andThen(Fiber.join(producer), Effect.never)
			)
		})
	)

	/**
	 * The lane on the shared feed (shared feed design §4.4):
	 * a cursor instead of a subscription and a queue. Take `(cursor, position]`
	 * from the window or the database, process it, move the cursor to the
	 * take's `upTo`. When caught up, the checkpoint follows the cursor at most
	 * once per `idleTick` (the idle advance, without `count`).
	 */
	const runLeasedOnFeed = (feed: Context.Service.Shape<typeof Feed.EventFeed>) =>
		Effect.scoped(
			Effect.gen(function* () {
				const store = yield* EventStoreReader
				const sequenced = yield* Sequenced
				const sql = yield* SqlClient.SqlClient
				const consumer = yield* Consumer.make(feed, {
					id: projectorId,
					tags: eventTags,
					...(spec.freshness === undefined ? {} : { freshness: spec.freshness }),
					bulkTags: Arr.filter(eventTags, (tag) => spec.handlers[tag]?.bulk === true),
				})
				// The take in flight, for the checkpoint row's oldest pending event.
				const pending = yield* Ref.make<{
					readonly items: ReadonlyArray<LaneItem>
					readonly after: number | null
				}>({ items: [], after: null })
				const persistedMs = (item: LaneItem): Option.Option<number> =>
					Feed.isUndecodable(item)
						? Option.none()
						: Option.some(DateTime.toEpochMillis(item.stored.persistedAt))
				const tenure = yield* openTenureWith(
					Option.some({
						pendingAfter: (seq: number) =>
							Effect.map(Ref.get(pending), (p) =>
								Option.getOrElse(
									Option.flatMap(
										Arr.findFirst(p.items, (i) => sequenceOf(i) > seq && !Feed.isUndecodable(i)),
										persistedMs
									),
									() => p.after
								)
							),
						onCommitted: (events: ReadonlyArray<AnyEvent>, at: number) =>
							consumer.committed(events, Option.some(at)),
					})
				)
				const start = yield* tenure.checkpoint
				const limit = consumer.limit(batchSize)
				yield* Effect.logInfo(
					`Projector ${projectorName}: started on the shared feed (${eventTags.length} event tags, checkpoint=${start}, epoch=${tenure.epoch}, ${consumer.settings.tier} ${consumer.settings.requirementMs} ms, linger ${consumer.settings.lingerMs} ms, batch ${limit})`
				)
				// The requirement on the checkpoint row, and the SLA paused while a
				// `.version` replay runs (freshness SLA §3.4).
				yield* SubscriptionRef.changes(statusRef).pipe(
					Stream.map((s) => s.phase === "replaying"),
					Stream.changes,
					Stream.runForEach((paused) =>
						consumer.setPaused(paused).pipe(
							Effect.andThen(
								markFreshness({
									schema,
									projectorId,
									requirementMs: consumer.settings.requirementMs,
									paused,
								})
							),
							Effect.catch((e) =>
								Effect.logWarning(`Projector ${projectorName}: could not record its freshness`, e)
							),
							Effect.provideService(SqlClient.SqlClient, sql)
						)
					),
					Effect.forkScoped
				)
				const lastIdleWrite = yield* Ref.make(0)
				const idleMs = Duration.toMillis(idleTick)
				// Catch-up: while the lane reads full batches from the database (far
				// behind, as during a bulk import), its batch doubles up to
				// CATCH_UP_GROWTH × its own: fewer transactions and checkpoint writes
				// for the same events. Back to its own size once a take is short or
				// comes from the window (it has caught up).
				const batchLimit = yield* Ref.make(limit)
				const unsettled = yield* Ref.make(true)

				const step = (cursor: number) =>
					Effect.gen(function* () {
						const position = yield* consumer.position
						if (position > cursor) {
							const current = yield* Ref.get(batchLimit)
							const taken = yield* consumer.take(cursor, position, current)
							yield* Ref.set(
								batchLimit,
								taken.source === "database" && taken.items.length >= current
									? Math.min(current * 2, limit * CATCH_UP_GROWTH)
									: limit
							)
							if (taken.items.length > 0) {
								// What stays pending once this take commits: the next event of the
								// tags in the window; after a full database read, more exist that
								// are no younger than its last item.
								const after =
									taken.source === "database" && taken.items.length >= current
										? Option.flatMap(Arr.last(taken.items), persistedMs)
										: yield* consumer.pendingAfter(taken.upTo)
								yield* Ref.set(pending, { items: taken.items, after: Option.getOrNull(after) })
								yield* consumer.withBatchPermit(
									tenure.process(taken.items),
									consumer.priorityOf(taken.items)
								)
								yield* Ref.set(unsettled, true)
							}
							// Let every other fiber run between batches (the health and console
							// routes, the other lanes): decoding and building a full batch is
							// synchronous work, and a lane catching up goes batch after batch.
							yield* Effect.yieldNow
							return taken.upTo
						}
						yield* consumer.idle(cursor)
						// Caught up: what the batches deferred, once.
						if (yield* Ref.get(unsettled))
							yield* consumer.withBatchPermit(settleWhenIdle(tenure, unsettled))
						const checkpoint = yield* tenure.checkpoint
						if (checkpoint >= cursor) {
							yield* consumer.wake(cursor)
							return cursor
						}
						const now = yield* Clock.currentTimeMillis
						const wait = idleMs - (now - (yield* Ref.get(lastIdleWrite)))
						if (wait > 0) {
							yield* Effect.raceFirst(consumer.wake(cursor), Effect.sleep(Duration.millis(wait)))
							return cursor
						}
						yield* Ref.set(pending, { items: [], after: null })
						yield* idleAdvance({
							projector: projectorName,
							sequenced,
							checkpoint,
							to: cursor,
							advance: (seq) => consumer.withBatchPermit(tenure.advanceTo(seq)),
						})
						yield* Ref.set(lastIdleWrite, now)
						return cursor
					})

				const loop = (
					cursor: number
				): Effect.Effect<
					never,
					Effect.Error<ReturnType<typeof step>>,
					Effect.Services<ReturnType<typeof step>>
				> => Effect.flatMap(step(cursor), loop)
				return yield* loop(start)
			})
		)

	/** The shared feed when the process has one, else the subscription. */
	const runLeasedChosen = Effect.flatMap(Effect.serviceOption(Feed.EventFeed), (feed) =>
		Option.match(feed, { onNone: () => runLeased, onSome: runLeasedOnFeed })
	)

	const run: BuiltRuntimeProjector["run"] = runWhileLeased(leaseKey, runLeasedChosen, {
		onStandby: setPhase("standby"),
	}).pipe(
		Effect.catchTags({
			ProjectorPoisonError: (e) => Effect.die(e),
			DeclarationError: (e) => Effect.die(e),
			DeclarationDriftError: (e) => Effect.die(e),
			DdlParseError: (e) => Effect.die(e),
		}),
		retryTransient({ label: `Projector ${projectorName}` }),
		Effect.tapCause((cause) =>
			Cause.hasInterruptsOnly(cause)
				? setPhase("stopped")
				: Effect.all([
						Queue.failCause(cpMailbox, cause),
						setPhase("error"),
						Effect.logError(`Projector ${projectorName}: stopped`),
					])
		),
		Effect.annotateLogs({
			"projector.name": projectorName,
			"projector.schema": schema,
			"projector.id": projectorId,
		})
	)

	const getCheckpoint = readCheckpoint(schema, projectorId)

	/**
	 * The step's apply (inline projections design §5.2): the batch path of a
	 * tenure without its setup, epoch or bisection; a handler's failure is
	 * classified as the tenure's is ({@link classifyFailure}). Handlers compute intents
	 * from the rows as they stand, the combined segments are emitted in the
	 * step's transaction. A sequential handler's event comes first in its step
	 * (`runsAlone`), so it sees what the steps before it committed.
	 */
	const catchUp = CatchUp.makeUnit({
		id: projectorId,
		name: projectorName,
		schema,
		registry: spec.registry,
		tags: eventTags,
		freshness: Option.fromNullishOr(spec.freshness),
		setup: Effect.map(declaration, (d) =>
			CatchUp.SetupExpectation.Model({ modelHash: modelHash(d, spec.smartTags), version })
		),
		postgraphile: spec.smartTags !== undefined,
		runsAlone: isSequential,
		install: Effect.map(installSetup, (o) => ({ ran: o.ran, replay: o.replay })),
		...Option.match(Option.fromNullishOr(spec.settle), {
			onNone: () => ({}),
			onSome: (settle) => ({ settle: Effect.asVoid(settle) }),
		}),
		apply: (events) =>
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient
				const store = yield* EventStoreReader
				const tables = tablesOf(yield* declaration)
				const lookup = yield* Lookup.make(schema, tables)
				const ctx: HandlerContext = { lookup, schema, sql }
				// Each handler's outcome is captured, as the tenure's are, and
				// classified by the same rule (`classifyFailure`): an event its
				// handler cannot read is passed and recorded (the step records it
				// in its transaction), any other failure fails the step with its
				// cause as it was (a defect stays a defect).
				const exits = yield* Effect.forEach(
					events,
					(event) =>
						Effect.exit(
							Effect.suspend(() =>
								Option.match(Option.fromNullishOr(spec.handlers[event.tag]), {
									onNone: () => Effect.succeed<ReadonlyArray<Intent>>([]),
									onSome: (h) => Effect.provideService(h.run(event, ctx), EventStoreReader, store),
								})
							)
						),
					{ concurrency: "unbounded" }
				)
				const intents: Array<Intent> = []
				const unreadable: Array<UndecodableEvent> = []
				for (const [i, exit] of exits.entries()) {
					if (Exit.isSuccess(exit)) {
						intents.push(...exit.value)
						continue
					}
					const cause = Cause.squash(exit.cause)
					const kind = classifyFailure(cause)
					if (!HandlerFailure.$is("Skip")(kind)) return yield* Effect.failCause(exit.cause)
					unreadable.push(unreadableOf(events[i]!, kind.reason, cause))
				}
				yield* runSegmentsWith(tables, sql)(combine(intents))
				return { applied: events.length - unreadable.length, skipped: 0, unreadable }
			}),
		onUndecodable: (undecodable) =>
			Effect.andThen(
				Metric.update(metrics.eventsFailed, 1),
				undecodableTracker.note(undecodable, "passed by a step, checkpoint advanced past it")
			),
		onApplied: (applied) => Metric.update(metrics.eventsProcessed, applied),
	})

	return {
		id: projectorId,
		name: projectorName,
		description: spec.description ?? "",
		eventTags,
		schema,
		declarationItems: spec.declaration,
		spec,
		version,
		declaration,
		status: statusRef,
		run,
		execute: run,
		step: catchUp.step,
		metrics,
		getLastError: Ref.get(lastErrorRef),
		getUndecodable: undecodableTracker.summary,
		getCheckpoint,
		getLag: Effect.gen(function* () {
			const store = yield* EventStoreReader
			const sequenced = yield* Sequenced
			const checkpoint = yield* getCheckpoint
			return (yield* sequenced.head.current) - checkpoint
		}),
		checkpointStream: Stream.concat(Stream.make(null), Stream.fromQueue(cpMailbox)),
		openTenure,
		runUntilCaughtUp,
		catchUp,
	}
}
