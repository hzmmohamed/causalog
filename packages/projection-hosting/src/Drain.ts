/**
 * The drain: "run until caught up, then exit". Every unit is stepped
 * (`CatchUp.ts`) up to the store's head at wake time, within a budget (the
 * host's timeout minus a margin), at most `concurrency` units at a time. The steps hold only
 * transaction locks, so a drain needs no lease session: it works behind a
 * transaction-mode pooler, beside a long-running runner (whose leases make
 * its steps `Busy`) and beside read-time steps and other drains (the lock
 * excludes them; `GREATEST` keeps every row monotonic).
 *
 * A unit with a settle (`CatchUpUnit.settle`: the work its steps deferred,
 * such as a composed projector's whole-network recomputes) is settled once
 * after its steps, when it ended at the head (`CaughtUp`, or `AtHead`, which
 * also settles what an earlier run left due). So between a run's steps and
 * its settle, and until the next run when the budget ran out first, reads see
 * that unit's deferred figures as they were: stale by at most one run.
 *
 * Callers: the NEAR drain woken by SQS, the ANALYTIC drain on a schedule, the
 * backfill (`owner`, after the setups). Units step on the provided
 * `SqlClient`: the one projections target today (placement §7).
 *
 * Logs (production keeps WARN and above): a failed step or settle is one
 * ERROR line, `projector step failed` / `projector settle failed`, with the
 * unit (`projector`, `schema`, `head`), where it was (`checkpoint`, and the
 * run of events it was applying: `events_first`..`events_last`,
 * `event_tags`) and why (`failureFields`: the server's message and SQLSTATE
 * under a `SqlError`). The run's summary and its per-unit concerns
 * (`concernsOf`) are the caller's, which reads where each unit was left.
 *
 * Not exported by any published entry point (DR-15): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 */
import { Budget } from "../../causalog/src/Budget.js"
import { Sequenced } from "../../causalog/src/StoreCapabilities.js"
import * as SqlClient from "effect/sql/SqlClient"
import {
	Cause,
	Clock,
	Data,
	Duration,
	Effect,
	HashMap,
	Metric,
	Option,
	pipe,
	Schema as S,
	SchemaTransformation,
} from "effect"
import * as Arr from "effect/Array"

import { EventStoreReader } from "../../causalog/src/EventStore.js"
import { failureFields, failureMessage } from "../../causalog/src/Failure.js"
import * as CatchUp from "../../projection-postgres/src/CatchUp.js"
import type { CatchUpUnit, StepOutcome } from "../../projection-postgres/src/CatchUp.js"
import { readCheckpointState } from "../../projection-postgres/src/Checkpoint.js"
import type { CheckpointState } from "../../projection-postgres/src/Checkpoint.js"

/**
 * How one unit ended a drain. `applied`: events whose handler ran;
 * `skipped`: rows its steps passed without effect (undecodable, no handler,
 * a payload the handler could not read).
 */
export type UnitDrain = Data.TaggedEnum<{
	/** At or past the head before the run: no step taken (one read of its row). */
	AtHead: { readonly checkpoint: number }
	/** Stepped to the head. */
	CaughtUp: {
		readonly checkpoint: number
		readonly steps: number
		readonly applied: number
		readonly skipped: number
	}
	/** Someone else holds its lock (the Kubernetes runner, another drain, a read): they apply it. */
	Busy: { readonly steps: number; readonly applied: number; readonly skipped: number }
	/** Its row is paused (a `.version` replay in the backfill, an operator). */
	Paused: {}
	/** Its schema is not set up for this code: the backfill (the DDL owner) has not run it. */
	SetupMismatch: { readonly detail: string }
	/**
	 * A step (or the settle) failed and rolled back; the next run retries it
	 * from the row. The counts are what the steps before it committed.
	 */
	Failed: {
		readonly message: string
		readonly steps: number
		readonly applied: number
		readonly skipped: number
	}
	/** The budget ran out first (a step in flight rolled back); the next run continues. */
	OutOfTime: { readonly steps: number; readonly applied: number; readonly skipped: number }
}>
export const UnitDrain = Data.taggedEnum<UnitDrain>()

export interface DrainReport {
	/** What the run stepped to: the head at wake time (or the requested `to`). */
	readonly head: number
	readonly byUnit: HashMap.HashMap<string, UnitDrain>
	/** Each unit's checkpoint when the run reached it (None: no row yet, or unreadable). */
	readonly before: HashMap.HashMap<string, Option.Option<number>>
	readonly elapsed: Duration.Duration
}

const counts = { steps: S.Number, applied: S.Number, skipped: S.Number }

/** One unit's outcome ({@link UnitDrain}) as a schema: a tagged struct per outcome, JSON as it is. */
export const UnitOutcomeSchema: S.Codec<UnitDrain> = S.Union([
	S.TaggedStruct("AtHead", { checkpoint: S.Number }),
	S.TaggedStruct("CaughtUp", { checkpoint: S.Number, ...counts }),
	S.TaggedStruct("Busy", counts),
	S.TaggedStruct("Paused", {}),
	S.TaggedStruct("SetupMismatch", { detail: S.String }),
	S.TaggedStruct("Failed", { message: S.String, ...counts }),
	S.TaggedStruct("OutOfTime", counts),
])

/** A record of JSON values by unit, decoded to a `HashMap` of their types. */
const byUnitId = <V extends S.Top>(value: V) =>
	S.Record(S.String, value).pipe(
		S.decodeTo(
			S.HashMap(S.String, S.toType(value)),
			SchemaTransformation.transform<HashMap.HashMap<string, V["Type"]>, S.Record.Type<S.String, V>>({
				decode: (record) => HashMap.fromIterable(Object.entries(record) as Array<[string, V["Type"]]>),
				encode: (map) => Object.fromEntries(map) as S.Record.Type<S.String, V>,
			})
		)
	)

/** The JSON form of a {@link DrainReport} ({@link Report}'s `Encoded`). */
export interface ReportJson {
	readonly head: number
	/** Each unit's outcome by its id. */
	readonly byUnit: { readonly [unit: string]: UnitDrain }
	/** Each unit's checkpoint when the run reached it, `null` for none. */
	readonly before: { readonly [unit: string]: number | null }
	/** Milliseconds. */
	readonly elapsed: number
}

/**
 * The drain's report as a stable schema (the Alchemy amendment): what a
 * host reads of a run (`Wake.toBatchResponse`, `Causalog.Materialisation`'s
 * progress line). It encodes to JSON as {@link ReportJson}: the outcomes by
 * unit id as tagged structs, `before` as a checkpoint or `null`, `elapsed` in
 * milliseconds; decoding gives the {@link DrainReport} back.
 */
export const Report: S.Codec<DrainReport, ReportJson> = S.Struct({
	head: S.Number,
	byUnit: byUnitId(UnitOutcomeSchema),
	before: byUnitId(S.OptionFromNullOr(S.Number)),
	elapsed: S.DurationFromMillis,
})

export interface DrainOptions {
	readonly units: ReadonlyArray<CatchUpUnit<string>>
	/** Step up to here; by default the store's head when the run starts. */
	readonly to?: number
	/**
	 * The whole run's budget: no step starts after it, the one in flight is
	 * interrupted. Without it the run reads `Budget` when it starts (L03-5),
	 * so the host must provide one: there is no default.
	 */
	readonly budget?: Duration.Duration
	/** Units stepped at a time (each holds one target connection). */
	readonly concurrency: number
	/** Rows per step; by default the unit's `freshness.maxBatch`, else {@link DEFAULT_MAX_EVENTS}. */
	readonly maxEvents?: number
	/** The DDL owner's run (the backfill): applies paused rows (`StepBound.owner`). */
	readonly owner?: boolean
	/** How long one step of more than one row may take before it is retried smaller; default {@link STEP_SLICE}. */
	readonly stepSlice?: Duration.Duration
}

/**
 * The step guard (a step too large to commit within the budget otherwise
 * ends every run OutOfTime where it began): a step of more than one row that runs longer
 * than this is interrupted (rolled back, its query cancelled) and retried
 * with a quarter of the rows, down to one; a step that commits doubles them
 * back towards the unit's size. A pathological range then advances, a few
 * rows a step, instead of wedging the unit. A one-row step has the rest of
 * the budget.
 */
export const STEP_SLICE = Duration.minutes(2)

/** How long the owner's step waits before it tries a unit whose lock someone else holds again. */
export const OWNER_BUSY_WAIT = Duration.seconds(2)

/** Rows per step for a unit that declares no requirement (the old builders' default batch). */
export const DEFAULT_MAX_EVENTS = 500

const metrics = {
	units: Metric.counter("projector_drain_units_total", {
		description: "Units a drain run ended, by outcome",
		incremental: true,
	}),
	duration: Metric.histogram("projector_drain_duration_seconds", {
		boundaries: Metric.boundariesFromIterable([0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 300]),
		description: "Duration of a drain run",
	}),
}

/** The unit's row as the run finds it (None: no row yet, or unreadable: step it). */
const startOf = (unit: CatchUpUnit<string>) =>
	readCheckpointState(unit.schema, unit.id).pipe(
		Effect.orElseSucceed(() => Option.none<CheckpointState>())
	)

/** The row's checkpoint when it is at or past `head` and not paused: no step needed. */
const atHead = (start: Option.Option<CheckpointState>, head: number) =>
	Option.map(
		Option.filter(start, (state) => !state.paused && state.checkpoint >= head),
		(state) => state.checkpoint
	)

/**
 * Where a failed step was, as log fields: the run of events its handlers
 * were applying (`ApplyFailed`), else the checkpoint the run found.
 */
const positionFields = (cause: unknown, before: Option.Option<number>) =>
	cause instanceof CatchUp.ApplyFailed
		? {
				checkpoint: cause.checkpoint,
				events_first: cause.firstSequence,
				events_last: cause.lastSequence,
				event_tags: cause.tags.join(","),
				events: cause.events,
			}
		: Option.match(before, { onNone: () => ({}), onSome: (checkpoint) => ({ checkpoint }) })

type Counts = { readonly steps: number; readonly applied: number; readonly skipped: number }

/**
 * A step that failed or died, with what the unit's steps before it committed
 * (they stay committed: each step is its own transaction).
 */
class Stopped extends Data.TaggedError("Stopped")<{
	readonly error: unknown
	readonly defect: boolean
	readonly counts: Counts
}> {}

const drainUnit = (
	unit: CatchUpUnit<string>,
	head: number,
	before: Option.Option<number>,
	maxEvents: number,
	owner: boolean,
	deadlineAt: number,
	sliceMs: number
): Effect.Effect<UnitDrain, never, SqlClient.SqlClient | EventStoreReader | Sequenced> => {
	const loop = (
		steps: number,
		applied: number,
		skipped: number,
		size: number
	): Effect.Effect<UnitDrain, Stopped, SqlClient.SqlClient | EventStoreReader | Sequenced> =>
		Effect.gen(function* () {
			const remaining = deadlineAt - (yield* Clock.currentTimeMillis)
			if (remaining <= 0) return UnitDrain.OutOfTime({ steps, applied, skipped })
			const sliced = size > 1 && sliceMs < remaining
			const committed = { steps, applied, skipped }
			const outcome = yield* unit
				.step({ to: head, maxEvents: size, ...(owner ? { owner } : {}) })
				.pipe(
					Effect.timeoutOption(Duration.millis(sliced ? sliceMs : remaining)),
					Effect.catchTag("StepFailed", (failed) =>
						Effect.fail(new Stopped({ error: failed.cause, defect: false, counts: committed }))
					),
					// A defect is this unit's too: effect's `withTransaction` dies when its
					// ROLLBACK fails, as on a session the server has terminated, and a
					// handler's `throw` is one. The other units go on.
					Effect.catchDefect((defect) =>
						Effect.fail(new Stopped({ error: defect, defect: true, counts: committed }))
					)
				)
			return yield* Option.match(outcome, {
				onNone: () =>
					sliced
						? Effect.andThen(
								Effect.logWarning("projector step sliced").pipe(
									Effect.annotateLogs({
										rows: size,
										retry_rows: Math.max(1, Math.floor(size / 4)),
										slice_ms: sliceMs,
									})
								),
								loop(steps, applied, skipped, Math.max(1, Math.floor(size / 4)))
							)
						: Effect.succeed(UnitDrain.OutOfTime({ steps, applied, skipped })),
				onSome: (o: StepOutcome) =>
					CatchUp.StepOutcome.$match(o, {
						// A row at the head, or a head below `to` (the store's own clamp).
						UpToDate: ({ checkpoint }) =>
							Effect.succeed(UnitDrain.CaughtUp({ checkpoint, steps, applied, skipped })),
						Advanced: (a) =>
							a.to >= head
								? Effect.succeed(
										UnitDrain.CaughtUp({
											checkpoint: a.to,
											steps: steps + 1,
											applied: applied + a.applied,
											skipped: skipped + a.skipped,
										})
									)
								: loop(
										steps + 1,
										applied + a.applied,
										skipped + a.skipped,
										Math.min(maxEvents, size * 2)
									),
						// The owner must apply its rows (a `.version` replay): someone holding
						// the lock for a moment (another drain finding the row paused, a
						// read-time step) is waited out, within the budget.
						Busy: () =>
							owner
								? Effect.andThen(Effect.sleep(OWNER_BUSY_WAIT), loop(steps, applied, skipped, size))
								: Effect.succeed(UnitDrain.Busy({ steps, applied, skipped })),
						Paused: () => Effect.succeed(UnitDrain.Paused()),
						SetupMismatch: ({ detail }) => Effect.succeed(UnitDrain.SetupMismatch({ detail })),
					}),
			})
		})
	const failed = (error: unknown, defect: boolean, committed: Counts) =>
		Effect.as(
			Effect.logError("projector step failed", defect ? Cause.die(error) : Cause.fail(error)).pipe(
				Effect.annotateLogs({
					...positionFields(error, before),
					...failureFields(error),
					...(defect ? { defect: true } : {}),
				})
			),
			UnitDrain.Failed({ message: failureMessage(error), ...committed })
		)
	return loop(0, 0, 0, maxEvents).pipe(
		Effect.catchTag("Stopped", (stopped) => failed(stopped.error, stopped.defect, stopped.counts)),
		// A defect outside a step (the drain's own): which steps committed is not known here.
		Effect.catchDefect((defect) => failed(defect, true, { steps: 0, applied: 0, skipped: 0 }))
	)
}

/** What a drain run needs: the target's client and the store. */
type DrainNeeds = SqlClient.SqlClient | EventStoreReader | Sequenced

/**
 * One drain run: every unit not already at the head is stepped to it,
 * within the budget. Never fails: every problem is an outcome in the report.
 * Without `budget` it reads the {@link Budget} in context when it starts.
 */
export function run(
	options: DrainOptions & { readonly budget: Duration.Duration }
): Effect.Effect<DrainReport, never, DrainNeeds>
export function run(options: DrainOptions): Effect.Effect<DrainReport, never, DrainNeeds | Budget>
export function run(options: DrainOptions): Effect.Effect<DrainReport, never, DrainNeeds | Budget> {
	return Effect.gen(function* () {
		const budget = options.budget ?? (yield* (yield* Budget).remaining)
		const start = yield* Clock.currentTimeMillis
		const deadlineAt = start + Duration.toMillis(budget)
		const head = yield* Option.match(Option.fromNullishOr(options.to), {
			onSome: Effect.succeed,
			onNone: () =>
				Effect.flatMap(Sequenced, (sequenced) => sequenced.head.current).pipe(
					Effect.orDie
				),
		})
		const outcomes = yield* Effect.forEach(
			options.units,
			(unit) =>
				Effect.gen(function* () {
					const owner = options.owner === true
					const start = yield* startOf(unit)
					const before = Option.map(start, (state) => state.checkpoint)
					const at = atHead(start, head)
					if (Option.isSome(at))
						return {
							unit: unit.id,
							before,
							outcome: yield* settleUnit(
								unit,
								UnitDrain.AtHead({ checkpoint: at.value }),
								owner,
								deadlineAt
							),
						}
					const maxEvents =
						options.maxEvents ??
						Option.match(unit.freshness, {
							onNone: () => DEFAULT_MAX_EVENTS,
							onSome: (f) => f.maxBatch,
						})
					const outcome = yield* drainUnit(
						unit,
						head,
						before,
						maxEvents,
						owner,
						deadlineAt,
						Duration.toMillis(options.stepSlice ?? STEP_SLICE)
					)
					return {
						unit: unit.id,
						before,
						outcome: yield* settleUnit(unit, outcome, owner, deadlineAt),
					}
				}).pipe(Effect.annotateLogs({ projector: unit.id, schema: unit.schema, head })),
			{ concurrency: options.concurrency }
		)
		const elapsed = Duration.millis((yield* Clock.currentTimeMillis) - start)
		const byUnit = Arr.map(outcomes, (o) => [o.unit, o.outcome] as const)
		yield* Effect.forEach(
			byUnit,
			([unit, outcome]) =>
				Metric.update(
					Metric.withAttributes(metrics.units, { projector: unit, outcome: outcome._tag }),
					1
				),
			{ discard: true }
		)
		yield* Metric.update(metrics.duration, Duration.toMillis(elapsed) / 1000)
		yield* Effect.annotateCurrentSpan({
			"drain.head": head,
			"drain.units": options.units.length,
			"drain.outcomes": describeOutcomes(byUnit),
		})
		return {
			head,
			byUnit: HashMap.fromIterable(byUnit),
			before: HashMap.fromIterable(Arr.map(outcomes, (o) => [o.unit, o.before] as const)),
			elapsed,
		}
	}).pipe(Effect.withSpan("projector.drain"))
}

/** A unit the owner's run ({@link runAll}) could not bring to the head. */
export class UnitIncomplete extends Data.TaggedError("UnitIncomplete")<{
	readonly unit: string
	readonly outcome: UnitDrain
}> {
	override get message() {
		return `${this.unit} did not reach the head: ${describeUnit(this.outcome)}`
	}
}

/**
 * Whether a unit ended where the owner needs it: at the head, or stepped by
 * whoever holds its lock (`Busy`, only outside the owner's run: the owner
 * waits a lock out). Failed, OutOfTime, SetupMismatch and Paused did not.
 */
export const reachedHead = (outcome: UnitDrain): boolean =>
	UnitDrain.$match(outcome, {
		AtHead: () => true,
		CaughtUp: () => true,
		Busy: () => true,
		Paused: () => false,
		SetupMismatch: () => false,
		Failed: () => false,
		OutOfTime: () => false,
	})

/** One unit's outcome for a log line or an error's message. */
export const describeUnit = (outcome: UnitDrain): string =>
	UnitDrain.$match(outcome, {
		AtHead: ({ checkpoint }) => `at the head (${checkpoint})`,
		CaughtUp: ({ checkpoint, applied }) => `caught up to ${checkpoint} (${applied} applied)`,
		Busy: () => "its lock was held elsewhere",
		Paused: () => "its row is paused",
		SetupMismatch: ({ detail }) => `not set up for this code: ${detail}`,
		Failed: ({ message }) => `step failed: ${message}`,
		OutOfTime: ({ applied }) => `the budget ran out (${applied} applied)`,
	})

/**
 * The DDL owner's run (the backfill; `owner` is implied): every unit stepped
 * to one head as {@link run} does, at most `concurrency` at a time, within
 * one budget, but the first unit that ends short of the head
 * ({@link reachedHead}) ends the run: the units still stepping are
 * interrupted (a step in flight rolls back: its transaction never commits)
 * and the run fails with {@link UnitIncomplete}. So a failure is the
 * process's at once, not after the other units' hours.
 *
 * Its `budget` is required: it never reads {@link Budget} from context, as
 * {@link run} does without one. The owner's run is a deploy step that sizes
 * its own time, not an invocation of a host with a timeout.
 */
export const runAll = (
	options: Omit<DrainOptions, "owner" | "budget"> & { readonly budget: Duration.Duration }
): Effect.Effect<DrainReport, UnitIncomplete, SqlClient.SqlClient | EventStoreReader | Sequenced> =>
	Effect.gen(function* () {
		const start = yield* Clock.currentTimeMillis
		const deadlineAt = start + Duration.toMillis(options.budget)
		const head = yield* Option.match(Option.fromNullishOr(options.to), {
			onSome: Effect.succeed,
			onNone: () =>
				Effect.flatMap(Sequenced, (sequenced) => sequenced.head.current).pipe(
					Effect.orDie
				),
		})
		const reports = yield* Effect.forEach(
			options.units,
			(unit) =>
				Effect.gen(function* () {
					const left = deadlineAt - (yield* Clock.currentTimeMillis)
					const report = yield* run({
						...options,
						units: [unit],
						to: head,
						budget: Duration.millis(Math.max(0, left)),
						concurrency: 1,
						owner: true,
					})
					const outcome = Option.getOrElse(HashMap.get(report.byUnit, unit.id), () =>
						UnitDrain.OutOfTime({ steps: 0, applied: 0, skipped: 0 })
					)
					if (!reachedHead(outcome))
						return yield* Effect.fail(new UnitIncomplete({ unit: unit.id, outcome }))
					return report
				}),
			{ concurrency: options.concurrency }
		)
		return {
			head,
			byUnit: HashMap.fromIterable(Arr.flatMap(reports, (r) => HashMap.toEntries(r.byUnit))),
			before: HashMap.fromIterable(Arr.flatMap(reports, (r) => HashMap.toEntries(r.before))),
			elapsed: Duration.millis((yield* Clock.currentTimeMillis) - start),
		}
	}).pipe(Effect.withSpan("projector.drain.owner"))

/**
 * The unit's settle after its steps, when it ended at the head and time is
 * left. A settle that fails is the unit's failure (its steps stay committed;
 * the next run settles). One that finds the lock held is `Busy` with the
 * steps' counts (the holder settles), one that finds the row paused is
 * `Paused`, one that finds the setup changed is `SetupMismatch`: none of them
 * is reported `CaughtUp`.
 */
const settleUnit = (
	unit: CatchUpUnit<string>,
	outcome: UnitDrain,
	owner: boolean,
	deadlineAt: number
): Effect.Effect<UnitDrain, never, SqlClient.SqlClient | EventStoreReader | Sequenced> =>
	pipe(
		Option.fromNullishOr(unit.settle),
		Option.filter(() => UnitDrain.$is("CaughtUp")(outcome) || UnitDrain.$is("AtHead")(outcome)),
		Option.match({
			onNone: () => Effect.succeed(outcome),
			onSome: (settle) =>
				Effect.gen(function* () {
					const remaining = deadlineAt - (yield* Clock.currentTimeMillis)
					if (remaining <= 0) return outcome
					const settled = yield* settle(owner ? { owner } : {}).pipe(
						Effect.timeoutOption(Duration.millis(remaining))
					)
					return Option.match(settled, {
						onNone: () => UnitDrain.OutOfTime(countsOf(outcome)),
						onSome: CatchUp.SettleOutcome.$match({
							Settled: () => outcome,
							Busy: () => UnitDrain.Busy(countsOf(outcome)),
							Paused: () => UnitDrain.Paused(),
							SetupMismatch: ({ detail }) => UnitDrain.SetupMismatch({ detail }),
						}),
					})
				}).pipe(
					Effect.catchTag("StepFailed", (failed) =>
						Effect.as(
							Effect.logError("projector settle failed", Cause.fail(failed.cause)).pipe(
								Effect.annotateLogs(failureFields(failed.cause))
							),
							UnitDrain.Failed({ message: failureMessage(failed.cause), ...countsOf(outcome) })
						)
					),
					Effect.catchDefect((defect) =>
						Effect.as(
							Effect.logError("projector settle failed", Cause.die(defect)).pipe(
								Effect.annotateLogs({ ...failureFields(defect), defect: true })
							),
							UnitDrain.Failed({ message: failureMessage(defect), ...countsOf(outcome) })
						)
					)
				),
		})
	)

const countsOf = (outcome: UnitDrain): Counts =>
	UnitDrain.$is("CaughtUp")(outcome)
		? { steps: outcome.steps, applied: outcome.applied, skipped: outcome.skipped }
		: { steps: 0, applied: 0, skipped: 0 }

const describeOutcomes = (outcomes: ReadonlyArray<readonly [string, UnitDrain]>): string =>
	pipe(
		Arr.groupBy(outcomes, ([, o]) => o._tag),
		(groups) => Object.entries(groups),
		Arr.map(([tag, group]) => `${tag}=${group.length}`),
		Arr.join(",")
	)

/** For a log line: outcome counts, then every unit not caught up with its outcome. */
export const describe = (report: DrainReport): string => {
	const entries = HashMap.toEntries(report.byUnit)
	const notCaughtUp = Arr.filter(
		entries,
		([, o]) => !(UnitDrain.$is("AtHead")(o) || UnitDrain.$is("CaughtUp")(o))
	)
	return [
		`head ${report.head} in ${Duration.format(report.elapsed)}, ${appliedOf(report)} applied: ${describeOutcomes(entries)}`,
		...Arr.map(notCaughtUp, ([unit, o]) => `${unit}:${o._tag}`),
	].join("; ")
}

/** Events applied by the run, over every unit. */
export const appliedOf = (report: DrainReport): number =>
	HashMap.reduce(report.byUnit, 0, (n, o) =>
		UnitDrain.$match(o, {
			AtHead: () => n,
			CaughtUp: (c) => n + c.applied,
			Busy: (b) => n + b.applied,
			Paused: () => n,
			SetupMismatch: () => n,
			Failed: (f) => n + f.applied,
			OutOfTime: (t) => n + t.applied,
		})
	)

// ============================================================================
// Concerns: what a run's summary flags
// ============================================================================

/**
 * What the run's summary says is wrong with one unit (the drain's WARN
 * lines): each with its reason, so a stuck projector
 * is named on every run, in the log alone.
 */
export type Concern = Data.TaggedEnum<{
	/** Its row is paused: only the backfill's replay (the owner) steps it. */
	Paused: {}
	/** Not stepped: its schema is not set up for this code, or its lock was held elsewhere and it did not move. */
	Skipped: { readonly reason: string }
	/** Events of its tags wait above its checkpoint, and the run did not move it. */
	Stalled: { readonly reason: string }
	/** Its oldest waiting event is older than its declared requirement. */
	Late: { readonly latencyMs: number; readonly requirementMs: number }
}>
export const Concern = Data.taggedEnum<Concern>()

/** Where the run left a unit, read after it (a host's health check). */
export interface UnitReading {
	/** Its checkpoint when the run reached it (`DrainReport.before`). */
	readonly before: Option.Option<number>
	/** Its checkpoint after the run; None when it could not be read. */
	readonly after: Option.Option<number>
	/** An event of its tags waits above `after`. */
	readonly pending: boolean
	/** The age of that event; None when not measured. */
	readonly latencyMs: Option.Option<number>
	readonly requirementMs: Option.Option<number>
}

/**
 * The concerns of a unit after a run. Stuck is "events of its tags pending,
 * its checkpoint not moved past where the run found it" (a missing row
 * counts as 0): stalled when its own step failed or ran out of time, skipped
 * when someone else held its lock throughout. A paused row and a setup
 * mismatch are concerns whether or not anything waits (nothing steps them);
 * a paused row is never late (its requirement is suspended, as in the
 * health readings). A unit at the head has none.
 */
export const concernsOf = (outcome: UnitDrain, reading: UnitReading): ReadonlyArray<Concern> => {
	const moved = Option.exists(
		reading.after,
		(after) => after > Option.getOrElse(reading.before, () => 0)
	)
	const stuck = reading.pending && !moved
	const state: Option.Option<Concern> = UnitDrain.$match(outcome, {
		AtHead: () => Option.none(),
		CaughtUp: () => Option.none(),
		Paused: () => Option.some(Concern.Paused()),
		SetupMismatch: ({ detail }) =>
			Option.some(Concern.Skipped({ reason: `not set up for this code: ${detail}` })),
		Busy: () =>
			stuck
				? Option.some(
						Concern.Skipped({
							reason: "its lock was held elsewhere and its checkpoint did not move",
						})
					)
				: Option.none(),
		Failed: ({ message }) =>
			stuck ? Option.some(Concern.Stalled({ reason: `step failed: ${message}` })) : Option.none(),
		OutOfTime: () =>
			stuck
				? Option.some(Concern.Stalled({ reason: "the budget ran out before a step committed" }))
				: Option.none(),
	})
	const late = pipe(
		Option.zipWith(reading.latencyMs, reading.requirementMs, (latencyMs, requirementMs) => ({
			latencyMs,
			requirementMs,
		})),
		Option.filter((l) => l.latencyMs > l.requirementMs && !UnitDrain.$is("Paused")(outcome)),
		Option.map(Concern.Late)
	)
	return [...Option.toArray(state), ...Option.toArray(late)]
}

/**
 * `UnitDrain` and `Concern` as types under names of their own: the bundled
 * declaration file (tsup's dts rollup) keeps only the constructor of a type
 * and a value sharing a name inside `export * as Drain`.
 */
export type UnitOutcome = UnitDrain
export type UnitConcern = Concern
