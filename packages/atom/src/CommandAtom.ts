/**
 * Command atoms (`docs/architecture/queries.md` §9): a command as an
 * `effect/reactivity` function atom.
 *
 *     const loan = CommandAtom.make(LoanBook, { source: "local", runtime })
 *     registry.set(loan, { book, member })     // runs it
 *     registry.get(loan)                       // AsyncResult of its success
 *
 * Writing the input runs the command: with `source: "local"` by
 * `Commands.run` in the runtime (which provides the store, the `Actor` and
 * the services the command's `handle` reads), with the command's decoded input; with a client by its
 * procedure of the command's name. The atom's value is an `AsyncResult` of
 * the command's success, whose `position` is the commit token. On success,
 * every query atom of the same source in the same registry watches again
 * with `{ after: token }`, so its next answer includes the command's events.
 *
 * @module
 */
import { Effect, Option } from "effect"
import type { Schema as S } from "effect"
import { Atom } from "effect/reactivity"

import { Commands } from "causalog"
import type { Actor, CommandDomainError, CommandInfrastructureError, EventStore } from "causalog"
import type { AnyCommandDefinition } from "causalog"
import type { Position } from "causalog/store"

import { keyOf, tokenAtom } from "./Source.js"
import type { Client, ClientError, ClientRuntime, ClientWith } from "./Source.js"

/** `source: "local"`: `Commands.run` in `runtime`. */
export interface LocalOptions<D extends AnyCommandDefinition, ER> {
	readonly source: "local"
	/** The runtime providing the store, the `Actor` and the services the command's `handle` reads. */
	readonly runtime: Atom.AtomRuntime<EventStore | Actor.Identifier | Commands.ServicesOf<D>, ER>
}

/** `source: client`: the client's procedure of the command's name, run in `runtime` when it needs services. */
export type ClientOptions<C extends Client, N extends string, ER> = {
	/** A client holding the command's procedure: one of an `Api` that exposes the command. */
	readonly source: C & ClientWith<N>
} & ClientRuntime<C, N, ER>

/** The input a client's procedure `N` takes. */
export type ClientInput<C, N extends string> = C extends { readonly [K in N]: (input: infer I) => any } ? I : never

/** What a client's procedure `N` succeeds with. */
export type ClientSuccess<C, N extends string> = C extends {
	readonly [K in N]: (input: any) => Effect.Effect<infer A, any, any>
}
	? A
	: never

/**
 * A function atom running `command`: write its input to run it; its value
 * is the command's success (with the commit token, `position`) or refusal.
 */
export function make<D extends AnyCommandDefinition, ER = never>(
	command: D,
	options: LocalOptions<D, ER>
): Atom.AtomResultFn<
	S.Schema.Type<D["inputSchema"]>,
	Commands.SuccessOf<D>,
	CommandDomainError | CommandInfrastructureError | ER
>
export function make<D extends AnyCommandDefinition, C extends Client, ER = never>(
	command: D,
	options: ClientOptions<C, D["name"], ER>
): Atom.AtomResultFn<ClientInput<C, D["name"]>, ClientSuccess<C, D["name"]>, ClientError<C, D["name"]> | ER>
export function make(
	command: AnyCommandDefinition,
	options: { readonly source: "local" | Client; readonly runtime?: Atom.AtomRuntime<any, any> | undefined }
): Atom.AtomResultFn<unknown, unknown, unknown> {
	const token = tokenAtom(keyOf(options))
	const run = (input: unknown): Effect.Effect<{ readonly position: Position }, unknown, any> =>
		options.source === "local"
			? Commands.run(command, input as never)
			: (options.source[command.name] as (input: unknown) => Effect.Effect<{ readonly position: Position }>)(input)
	const fn = (input: unknown, get: Atom.FnContext) =>
		Effect.tap(run(input), (success) =>
			Effect.sync(() => get.set(token, Option.some({ position: success.position })))
		)
	return (options.runtime === undefined ? Atom.fn(fn) : options.runtime.fn(fn)) as never
}
