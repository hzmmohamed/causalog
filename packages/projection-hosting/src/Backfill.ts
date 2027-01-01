/**
 * The fill a deploy runs before traffic: each unit set up and stepped to the store's head within one budget, with
 * its progress as it goes (`Backfill.run`).
 */
import type * as SqlClient from "effect/sql/SqlClient"
import { Clock, Duration, Effect, HashMap, Option } from "effect"
import * as Arr from "effect/Array"
import { Sequenced } from "causalog/store"
import type { EventStoreReader } from "causalog/store"
import { CatchUp, Checkpoint } from "@causalog/projection-postgres"
import { failureMessage } from "causalog/internal"
import * as Drain from "./Drain.js"

/**
 * Where one unit of a {@link run} is: its id, its checkpoint, and the head the run fills to.
 *
 * @since 0.1.0
 * @experimental
 */
export interface Progress {
	/** The unit's id (its projector's). */
	readonly unit: string
	/** The last event its tables include: 0 before its first step. */
	readonly checkpoint: number
	/** The store's head when the run started: where the unit is stepped to. */
	readonly head: number
}

/**
 * Options of {@link run}.
 *
 * @since 0.1.0
 * @experimental
 */
export interface Options {
	/** The whole run's time, setups included: no step starts after it, and the step in flight is rolled back. */
	readonly budget: Duration.Input
	/**
	 * Called when the run reaches a unit and after each step it commits, with where the unit is. Its checkpoints
	 * never go back, and the last is the head when the unit is filled. Its effect, if it returns one, runs before the
	 * next step.
	 */
	readonly onProgress?: (progress: Progress) => Effect.Effect<void> | void
	/** Units set up and stepped at a time, each on one connection; 4 by default. */
	readonly concurrency?: number
	/** Fill to here instead of the store's head when the run starts. */
	readonly to?: number
}

/** What a {@link run} needs: the database of the units' tables, and the store they read. */
type Needs = SqlClient.SqlClient | EventStoreReader | Sequenced

/** A unit's checkpoint as it stands: `known` (the last one seen) with no row yet, or when it cannot be read. */
const checkpointOf = (unit: CatchUp.CatchUpUnit<string>, known: number) =>
	Checkpoint.readCheckpointState(unit.schema, unit.id).pipe(
		Effect.map(Option.match({ onNone: () => known, onSome: (state) => state.checkpoint })),
		Effect.orElseSucceed(() => known)
	)

/**
 * Sets up each of `projectors` and steps it to the store's head, within one budget: the fill a deploy runs before
 * it sends traffic to new code, and the one the command line runs. It takes declared projectors
 * (`Projector…build()`) and the warm queries' (`Warm.projectors` of `@causalog/projection-postgres`) alike. Its
 * report is the drain's (`Drain.DrainReport`).
 *
 * - Each unit's setup runs first (a no-op when unchanged), then its steps, each its own transaction, as the owner
 *   (a `.version` replay's paused row is stepped).
 * - `onProgress` is called when the run reaches a unit and after each step it commits.
 * - An interrupted run, or one that failed, leaves what it committed: the next run goes on from each unit's
 *   checkpoint. No event is applied twice.
 * - Two runs at once share the work: a unit one of them is stepping is waited for by the other, and both end at the
 *   head.
 * - The first unit that cannot be filled ends the run with `Drain.UnitIncomplete`, naming the unit and how far it
 *   got (its `checkpoint` and the `head`): a handler's failure (its message in the error's), a setup that failed,
 *   or the budget running out. The units still stepping stop, a step in flight rolled back.
 *
 * **Example** (Filling the catalogue's projector and warm queries at deploy)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Materialize, Model } from "causalog"
 * import { Runtime, Warm } from "@causalog/projection-postgres"
 * import { Backfill } from "@causalog/projection-hosting"
 * import { Filter, library, Query } from "./library.js"
 *
 * const CatalogueSize = Query.make("CatalogueSize", {
 *   description: "How many books the catalogue holds.",
 *   params: {},
 *   sources: () => Filter.tag("BookAdded"),
 *   fold: (f) => f.count(),
 *   materialize: Materialize.alwaysWarm(),
 * })
 * const Catalogue = Model.make("Catalogue", { events: library, commands: [], queries: [CatalogueSize] })
 *
 * declare const shelves: Runtime.BuiltRuntimeProjector
 *
 * // Under the store and the projectors' SqlClient: the log shows each unit's progress.
 * export const fill = Backfill.run([shelves, ...Warm.projectors(Catalogue, { schema: "warm" })], {
 *   budget: "10 minutes",
 *   onProgress: ({ unit, checkpoint, head }) => Effect.logInfo(`${unit}: ${checkpoint} of ${head}`),
 * })
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const run = (
	projectors: ReadonlyArray<{ readonly catchUp: CatchUp.CatchUpUnit<string> }>,
	options: Options
): Effect.Effect<Drain.DrainReport, Drain.UnitIncomplete, Needs> =>
	Effect.gen(function* () {
		const start = yield* Clock.currentTimeMillis
		const deadlineAt = start + Duration.toMillis(Duration.fromInputUnsafe(options.budget))
		const head =
			options.to ??
			(yield* Effect.flatMap(Sequenced, (sequenced) => sequenced.head.current).pipe(Effect.orDie))
		const report = (progress: Progress): Effect.Effect<void> =>
			options.onProgress === undefined
				? Effect.void
				: Effect.suspend(() => {
						const result = options.onProgress!(progress)
						return Effect.isEffect(result) ? result : Effect.void
					})
		const units = Arr.map(projectors, (p) => p.catchUp)
		const reports = yield* Effect.forEach(
			units,
			(unit) =>
				Effect.gen(function* () {
					yield* unit.setup.pipe(
						Effect.timeoutOrElse({
							duration: Duration.millis(Math.max(0, deadlineAt - (yield* Clock.currentTimeMillis))),
							orElse: () => Effect.fail(new Error("the budget ran out during its setup")),
						}),
						Effect.mapError(
							(cause) =>
								new Drain.UnitIncomplete({
									unit: unit.id,
									outcome: Drain.UnitDrain.Failed({
										message: `its setup failed: ${failureMessage(cause)}`,
										steps: 0,
										applied: 0,
										skipped: 0,
									}),
									head,
									cause,
								})
						)
					)
					const first = yield* checkpointOf(unit, 0)
					let last = first
					yield* report({ unit: unit.id, checkpoint: first, head })
					const left = deadlineAt - (yield* Clock.currentTimeMillis)
					const drained = yield* Drain.runAll({
						units: [unit],
						to: head,
						budget: Duration.millis(Math.max(0, left)),
						concurrency: 1,
						onAdvance: (id, checkpoint) =>
							Effect.suspend(() => {
								last = Math.max(last, checkpoint)
								return report({ unit: id, checkpoint: last, head })
							}),
					}).pipe(
						Effect.catchTag("UnitIncomplete", (incomplete) =>
							Effect.flatMap(checkpointOf(unit, last), (checkpoint) =>
								Effect.fail(new Drain.UnitIncomplete({ unit: unit.id, outcome: incomplete.outcome, checkpoint, head }))
							)
						)
					)
					// A unit another run stepped to the head (or past it) meanwhile: where it is now.
					const now = yield* checkpointOf(unit, last)
					if (now > last) yield* report({ unit: unit.id, checkpoint: now, head })
					return drained
				}).pipe(Effect.annotateLogs({ projector: unit.id, schema: unit.schema, head })),
			{ concurrency: options.concurrency ?? 4 }
		)
		return {
			head,
			byUnit: HashMap.fromIterable(Arr.flatMap(reports, (r) => HashMap.toEntries(r.byUnit))),
			before: HashMap.fromIterable(Arr.flatMap(reports, (r) => HashMap.toEntries(r.before))),
			elapsed: Duration.millis((yield* Clock.currentTimeMillis) - start),
		} satisfies Drain.DrainReport
	}).pipe(Effect.withSpan("projector.backfill"))
