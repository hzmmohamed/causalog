/**
 * Running a command, beside `Queries.run` (`docs/architecture/api-ergonomics.md`
 * §6 row 1):
 *
 *     const { ids } = yield* Commands.run(AssignPackage, { package, courier })
 *     ids.assignment   // by the name given in the chain
 *
 * `run` succeeds with what the command appended ({@link CommandSuccess}: `ids`
 * by name, `all` in chain order, `appended` what this call stored, the
 * `position` and the `reply`) and fails with its refusal, tagged by the name
 * its requirement gave `refuse` (so `Effect.catchTag("BookOnLoan", …)`
 * catches it), `AppendConflicted` when its reads changed before its append
 * on every attempt, `InputInvalid` for an input that does not decode, or an
 * infrastructure error, all typed. Each takes the
 * command's decoded input (its ids typed by their tags, as a result's `ids`
 * hold them) and still checks it when it runs: the input is encoded with the
 * command's schema and decoded again, so a cast id that names no event of its
 * tag is refused as `InputInvalid`, as over the wire. It always requires the `Actor`:
 * there is no implicit anonymous, so running a command without an
 * actor does not compile, whether or not its `handle` reads it. A command's own `execute` keeps the
 * refusal as a success value (`Result`) for the Api and its traces, where a
 * refusal is an answer, not an error; `run` is what application code calls.
 *
 * @module
 *
 * @since 0.1.0
 * @public
 */
import { Effect, Result, Schema } from "effect"

import type {
	CommandDefinition,
	CommandDomainError,
	CommandInfrastructureError,
	CommandPlan as Plan,
	CommandSuccess,
	PlannedBacklink as Backlink,
	PlannedEvent as Event,
	RunPlanOptions as PlanRunOptions,
} from "./CommandBuilder.js"
import { encodeInput } from "./InputInvalid.js"

import type { AnyCommandDefinition } from "./CommandRegistry.js"
import type * as Actor from "./Actor.js"
import type { EventStore } from "./EventStore.js"

/**
 * What a command would append: its draft events, the requirements that held, the position it read at, its reply.
 *
 * @since 0.1.0
 * @public
 */
export type CommandPlan = Plan
/**
 * One event of a {@link CommandPlan}.
 *
 * @since 0.1.0
 * @public
 */
export type PlannedEvent = Event
/**
 * A backlink of a planned event: an event id, or `{ ref }` to an earlier event of the plan.
 *
 * @since 0.1.0
 * @public
 */
export type PlannedBacklink = Backlink
/**
 * Options of `runPlan` (`onAppend`: runs just before the append starts).
 *
 * @since 0.1.0
 * @public
 */
export type RunPlanOptions = PlanRunOptions

/**
 * `runPlan` refused a plan (DR-80): appending now would not append exactly
 * the events approved. `reason` says why: `"events"`, the run drafted other
 * events than the plan's (another actor, another input, a handler that
 * reads what changed); `"moved"`, an event one of the plan's pinned reads
 * matches was stored after the plan's position (or that position is not
 * this store's). Nothing was appended. A moved store never un-moves: plan
 * again.
 *
 * @since 0.1.0
 * @public
 */
export class PlanChanged extends Schema.TaggedError<PlanChanged>()("PlanChanged", {
	command: Schema.String,
	reason: Schema.Literals(["events", "moved"]),
}) {
	override get message(): string {
		return this.reason === "events"
			? `${this.command}: running it now drafts other events than the plan approved`
			: `${this.command}: the store moved under the plan's reads since it was planned`
	}
}

/**
 * The input `run` takes for the command `D`: its decoded input, each id typed
 * by its tag (`Commands.InputOf<typeof LoanBook>`).
 *
 * @since 0.1.0
 * @public
 */
export type InputOf<D extends AnyCommandDefinition> = Schema.Schema.Type<D["inputSchema"]>

/**
 * What `run` succeeds with for the command `D`: its chain's ids, position and reply.
 *
 * @since 0.1.0
 * @public
 */
export type SuccessOf<D> =
	D extends CommandDefinition<infer Reg, any, infer Named, infer Reply, any, any, any, any>
		? CommandSuccess<Reg, Named, Reply>
		: never

/**
 * The names the command `D`'s requirements refuse it with (its refusals' tags).
 *
 * @since 0.1.0
 * @public
 */
export type RefusalsOf<D> = D extends CommandDefinition<any, any, any, any, any, any, any, infer Errors> ? Errors : never

/**
 * How running the command `D` fails short of its infrastructure: its refusals, `AppendConflicted`, `InputInvalid`.
 *
 * @since 0.1.0
 * @public
 */
export type FailureOf<D> = CommandDomainError<RefusalsOf<D>>

/**
 * The services the command `D`'s `handle` reads, which the caller provides besides the store.
 *
 * @since 0.1.0
 * @public
 */
export type ServicesOf<D> = D extends CommandDefinition<any, any, any, any, infer R, any, any, any> ? R : never

/**
 * Runs `command` with `input` (its decoded input):
 * succeeds with what it appended, fails with its refusal or an
 * infrastructure error. It needs the store, the `Actor` and the services the
 * command's `handle` reads.
 *
 * **Example** (Adding a book and lending it)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Actor, Commands } from "causalog"
 * import { Memory } from "causalog/memory"
 * import { BookAdded, LoanBook, library, MemberRegistered } from "./library.js"
 *
 * const program = Effect.gen(function* () {
 *   const book = (yield* Commands.run(BookAdded, { title: "Emma", isbn: "978-0141439587" })).ids.bookAdded
 *   const member = (yield* Commands.run(MemberRegistered, { name: "Mary" })).ids.memberRegistered
 *   const { ids } = yield* Commands.run(LoanBook, { book, member, day: "2026-12-14" })
 *   return ids.loan
 * })
 *
 * // One store for the whole program, and the actor every command needs.
 * Effect.runPromise(program.pipe(Actor.provide(Actor.test()), Effect.provide(Memory.layer(library)))).then(console.log)
 * // an id of the BookLoaned event the chain named "loan"
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const run = <D extends AnyCommandDefinition>(
	command: D,
	input: InputOf<D>
): Effect.Effect<
	SuccessOf<D>,
	FailureOf<D> | CommandInfrastructureError,
	EventStore | Actor.Actor | ServicesOf<D>
> =>
	Effect.flatMap(Effect.flatMap(encodeInput(command, input), command.execute), (result) =>
		Result.isSuccess(result)
			? Effect.succeed(result.success as SuccessOf<D>)
			: Effect.fail(result.failure as FailureOf<D>)
	)

/**
 * What running `command` with `input` would append, without appending it
 * (`CommandDefinition.plan`): the run up to its append, exactly (decode,
 * requirements, handler), so a plan never checks less than a run. Fails as
 * `run` fails; succeeds with the draft events ({@link CommandPlan}). For a
 * proposal a person confirms before it runs (`@causalog/api`'s `Api.confirm`).
 *
 * **Example** (Showing what a loan would append)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Actor, Commands } from "causalog"
 * import { Memory } from "causalog/memory"
 * import { BookAdded, LoanBook, library, MemberRegistered } from "./library.js"
 *
 * const program = Effect.gen(function* () {
 *   const book = (yield* Commands.run(BookAdded, { title: "Emma", isbn: "978-0141439587" })).ids.bookAdded
 *   const member = (yield* Commands.run(MemberRegistered, { name: "Mary" })).ids.memberRegistered
 *   const plan = yield* Commands.plan(LoanBook, { book, member, day: "2026-12-14" })
 *   return plan.events.map((event) => `${event.name}: ${event.tag}`)
 * })
 *
 * Effect.runPromise(program.pipe(Actor.provide(Actor.test()), Effect.provide(Memory.layer(library)))).then(console.log)
 * // [ 'loan: BookLoaned' ] (nothing appended)
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const plan = <D extends AnyCommandDefinition>(
	command: D,
	input: InputOf<D>
): Effect.Effect<
	Plan,
	FailureOf<D> | CommandInfrastructureError,
	EventStore | Actor.Actor | ServicesOf<D>
> =>
	Effect.flatMap(Effect.flatMap(encodeInput(command, input), command.plan), (result) =>
		Result.isSuccess(result) ? Effect.succeed(result.success) : Effect.fail(result.failure as FailureOf<D>)
	)

/**
 * Appends exactly the events `plan` approved for `input`, or nothing
 * (`CommandDefinition.runPlan`, DR-80): the run, as whoever runs it now,
 * must draft the plan's events field for field, and appends against
 * `plan.at`. Fails with `PlanChanged` (`"events"`: it drafts other events;
 * `"moved"`: an event the plan's pinned reads match was stored since), or as
 * `run` fails. Never retried on a conflict.
 *
 * **Example** (Lending a book once the loan is confirmed)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Actor, Commands } from "causalog"
 * import { Memory } from "causalog/memory"
 * import { BookAdded, LoanBook, library, MemberRegistered } from "./library.js"
 *
 * const program = Effect.gen(function* () {
 *   const book = (yield* Commands.run(BookAdded, { title: "Emma", isbn: "978-0141439587" })).ids.bookAdded
 *   const member = (yield* Commands.run(MemberRegistered, { name: "Mary" })).ids.memberRegistered
 *   const input = { book, member, day: "2026-12-14" }
 *   const plan = yield* Commands.plan(LoanBook, input)
 *   // … a person confirms the plan; then exactly its events are appended, or `PlanChanged`
 *   const { appended } = yield* Commands.runPlan(LoanBook, input, plan)
 *   return appended.length
 * })
 *
 * Effect.runPromise(program.pipe(Actor.provide(Actor.test()), Effect.provide(Memory.layer(library)))).then(console.log)
 * // 1
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const runPlan = <D extends AnyCommandDefinition>(
	command: D,
	input: InputOf<D>,
	plan: Plan,
	options?: PlanRunOptions
): Effect.Effect<
	SuccessOf<D>,
	FailureOf<D> | PlanChanged | CommandInfrastructureError,
	EventStore | Actor.Actor | ServicesOf<D>
> =>
	Effect.flatMap(
		Effect.flatMap(encodeInput(command, input), (encoded) => command.runPlan(encoded, plan, options)),
		(result) =>
			Result.isSuccess(result)
				? Effect.succeed(result.success as SuccessOf<D>)
				: Effect.fail(result.failure as FailureOf<D> | PlanChanged)
	)
