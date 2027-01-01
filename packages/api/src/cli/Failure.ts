/**
 * A failure of the `causalog` tool, shared by its subcommands: its message goes to standard error, with the exit code.
 *
 * @internal
 */
import { Data, Effect } from "effect"

/** A failure of the tool: its message on standard error, and the exit code. */
export class Failure extends Data.TaggedError("CliFailure")<{ readonly message: string; readonly exitCode: 1 | 2 }> {}

/** Fails the subcommand with `message`, exit code 1. */
export const fail = (message: string) => Effect.fail(new Failure({ message, exitCode: 1 }))

/** An error's message, or the value's text. */
export const messageOf = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))
