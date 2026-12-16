/**
 * Running a command, beside `Queries.run` (`docs/architecture/api-ergonomics.md`
 * §6 row 1, AE08):
 *
 *     const { ids } = yield* Commands.run(AssignPackage, { package, courier })
 *     ids.assignment   // by the name given in the chain
 *
 * `run` succeeds with what the command appended ({@link CommandSuccess}: `ids`
 * by name, `all` in chain order, `appended` what this call stored, the
 * `position` and the `reply`) and fails with its refusal
 * (`RequirementFailed`, `OptimisticLockError`, an input that does not decode)
 * or an infrastructure error, all typed. It always requires the `Actor`
 * (I02): there is no implicit anonymous, so running a command without an
 * actor does not compile, whether or not its `handle` reads it. A command's own `execute` keeps the
 * refusal as a success value (`Result`) for the Api and its traces, where a
 * refusal is an answer, not an error; `run` is what application code calls.
 *
 * @module
 */
import { Effect, Result } from "effect"
import type { Schema as S } from "effect"

import type {
	CommandDefinition,
	CommandDomainError,
	CommandInfrastructureError,
	CommandPlan,
	CommandSuccess,
} from "./CommandBuilder.js"
import type { AnyCommandDefinition } from "./CommandRegistry.js"
import type * as Actor from "./Actor.js"
import type { EventStore } from "./EventStore.js"

/** What `run` succeeds with for the command `D`: its chain's ids, position and reply. */
export type SuccessOf<D> =
	D extends CommandDefinition<infer Reg, any, infer Named, infer Reply, any, any, any, any>
		? CommandSuccess<Reg, Named, Reply>
		: never

/** The services the command `D`'s `handle` reads, which the caller provides besides the store. */
export type ServicesOf<D> = D extends CommandDefinition<any, any, any, any, infer R, any, any, any> ? R : never

/**
 * Runs `command` with `input` (its encoded input, as a client sends it):
 * succeeds with what it appended, fails with its refusal or an
 * infrastructure error. It needs the store, the `Actor` and the services the
 * command's `handle` reads.
 */
export const run = <D extends AnyCommandDefinition>(
	command: D,
	input: S.Codec.Encoded<D["inputSchema"]>
): Effect.Effect<
	SuccessOf<D>,
	CommandDomainError | CommandInfrastructureError,
	EventStore | Actor.Identifier | ServicesOf<D>
> =>
	Effect.flatMap(command.execute(input), (result) =>
		Result.isSuccess(result) ? Effect.succeed(result.success as SuccessOf<D>) : Effect.fail(result.failure)
	)

/**
 * What running `command` with `input` would append, without appending it
 * (`CommandDefinition.plan`): the run up to its append, exactly (decode,
 * requirements, handler), so a plan never checks less than a run. Fails as
 * `run` fails; succeeds with the draft events ({@link CommandPlan}). For a
 * proposal a person confirms before it runs (`@causalog/api`'s `Ai`).
 */
export const plan = <D extends AnyCommandDefinition>(
	command: D,
	input: S.Codec.Encoded<D["inputSchema"]>
): Effect.Effect<
	CommandPlan,
	CommandDomainError | CommandInfrastructureError,
	EventStore | Actor.Identifier | ServicesOf<D>
> =>
	Effect.flatMap(command.plan(input), (result) =>
		Result.isSuccess(result) ? Effect.succeed(result.success) : Effect.fail(result.failure)
	)
