/**
 * Query and command atoms (`docs/architecture/queries.md` §9): a query's live
 * answer and a command, as `effect/reactivity` atoms of one source.
 *
 *     const atoms = Atoms.local(Atom.runtime(Memory.layer(registry)))
 *     const loans = atoms.query(OpenLoans, { book })   // the same atom for equal parameters
 *     const loan = atoms.command(LoanBook)
 *     registry.set(loan, { book, member })             // runs it; `loans` then reads after its commit token
 *
 *     const remote = Atoms.client(LibraryApi, client)  // a client of the Api: `Api.clientHttp`, `Api.clientInProcess`
 *
 * `Atoms.local(runtime)` watches each query with the in-process engine
 * (`Queries.watch`) over the store the runtime provides, and runs each command
 * with `Commands.run` in it. `Atoms.client(api, client)` calls the client's
 * `<name>.watch` and the command's procedure. A query atom's value is an
 * `AsyncResult` of {@link Value}: the answer, its `position`, and on a device
 * store the events authored here that the hub has not acknowledged
 * (`pendingLocal`); while there are any the answer is `provisional`.
 *
 * A query atom is the same atom for the same query and equal parameters, from
 * one `Atoms` object. After a command atom succeeds in a registry, the query
 * atoms of the same source in that registry watch again with
 * `{ after: token }`, so their next answer includes the command's events. The
 * source is the runtime for `Atoms.local` and the client for `Atoms.client`:
 * two objects over one runtime, or over one client, share the token, and a
 * local command does not move a client's atoms.
 *
 * @since 0.1.0
 * @experimental
 * @module
 */
import { Context, Effect, Option, Stream } from "effect"
import type { Cause, Schema as S, Scope } from "effect"
import { Atom } from "effect/reactivity"
import type { AsyncResult } from "effect/reactivity"

import { Commands, Queries } from "causalog"
import type {
	Actor,
	AnswerOf,
	AnyCommandDefinition,
	CommandDomainError,
	CommandInfrastructureError,
	EventStore,
	InputInvalid,
	ParamsOf,
	Query,
	StorageFailure,
} from "causalog"
import type { EventStoreReader, Position, PositionAhead, PositionFromAnotherInstance } from "causalog/store"
import type { LocalTagStats, SyncStatus } from "causalog/sync-ports"

import { tokenAtom } from "./Source.js"
import type { Client, ClientError, ClientRequirements } from "./Source.js"

/**
 * What a query atom holds once it has an answer.
 *
 * @since 0.1.0
 * @experimental
 */
export interface Value<A> {
	/** The query's answer. */
	readonly value: A
	/** What the answer includes: every event of the query's sources at or before this store position. */
	readonly position: Position
	/**
	 * Events authored on this store that the hub has not acknowledged (pending
	 * or blocked; `SyncStatus.syncProgress`), read with each answer. 0 on a
	 * store without sync ports and through a client.
	 */
	readonly pendingLocal: number
	/** `pendingLocal > 0`: the answer may still change when the hub admits or rejects this store's events. */
	readonly provisional: boolean
}

/**
 * Any query an atom can watch.
 *
 * @since 0.1.0
 * @experimental
 */
export type AnyQuery = Query<string, never, unknown, any>

/**
 * The errors of a local query atom: `Queries.watch`'s and the stream's end without an answer.
 *
 * @since 0.1.0
 * @experimental
 */
export type LocalError =
	| StorageFailure
	| PositionFromAnotherInstance
	| PositionAhead
	| InputInvalid
	| Cause.NoSuchElementError

/**
 * The atoms of one runtime ({@link local}): the in-process engine over the
 * store the runtime's layer provides. A query atom needs the store's reader;
 * a command atom the store, the `Actor` and the services the command's
 * `handle` reads.
 *
 * @since 0.1.0
 * @experimental
 */
export interface Local<R, ER> {
	/** The runtime the atoms run in. */
	readonly runtime: Atom.AtomRuntime<R, ER>
	/** The live answer of `query` for `params`: the same atom for equal parameters. */
	query<Q extends AnyQuery>(
		this: Local<EventStoreReader, ER>,
		query: Q,
		params: ParamsOf<Q>
	): Atom.Atom<AsyncResult.AsyncResult<Value<AnswerOf<Q>>, LocalError | ER>>
	/**
	 * A function atom running `command` with `Commands.run`: write its decoded
	 * input to run it; its value is the command's success (with the commit
	 * token, `position`) or refusal.
	 */
	command<D extends AnyCommandDefinition>(
		this: Local<EventStore | Actor.Actor | Commands.ServicesOf<D>, ER>,
		command: D
	): Atom.AtomResultFn<
		S.Schema.Type<D["inputSchema"]>,
		Commands.SuccessOf<D>,
		CommandDomainError | CommandInfrastructureError | ER
	>
}

/**
 * The names of the queries a client watches: each `<name>.watch` it holds.
 *
 * @since 0.1.0
 * @experimental
 */
export type WatchedBy<C> = {
	readonly [K in keyof C]: K extends `${infer N}.watch` ? N : never
}[keyof C]

/**
 * The input a client's procedure `N` takes.
 *
 * @since 0.1.0
 * @experimental
 */
export type ClientInput<C, N extends string> = C extends { readonly [K in N]: (input: infer I) => any } ? I : never

/**
 * What a client's procedure `N` succeeds with.
 *
 * @since 0.1.0
 * @experimental
 */
export type ClientSuccess<C, N extends string> = C extends {
	readonly [K in N]: (input: any) => Effect.Effect<infer A, any, any>
}
	? A
	: never

/**
 * What an `Api` tells {@link client}: the names it exposes. Any `Api` of
 * `@causalog/api` is one.
 *
 * @since 0.1.0
 * @experimental
 */
export interface Exposing<CN extends string = string, QN extends string = string> {
	readonly exposed: { readonly commands: ReadonlyArray<CN>; readonly queries: ReadonlyArray<QN> }
}

/**
 * The atoms of one client of an `Api` ({@link client}): a query the `Api`
 * exposes and the client watches (`<name>.watch`), and a command the `Api`
 * exposes and the client holds, run in `runtime` when the client needs
 * services.
 *
 * @since 0.1.0
 * @experimental
 */
export interface ClientAtoms<C, CN extends string, QN extends string, ER> {
	/** The live answer of `query` for `params`, through the client's `<name>.watch`: the same atom for equal parameters. */
	query<Q extends AnyQuery & { readonly name: QN & WatchedBy<C> }>(
		query: Q,
		params: ParamsOf<Q>
	): Atom.Atom<
		AsyncResult.AsyncResult<Value<AnswerOf<Q>>, ClientError<C, `${Q["name"]}.watch`> | Cause.NoSuchElementError | ER>
	>
	/**
	 * A function atom running `command` by the client's procedure of its name:
	 * write its input to run it; its value is the command's success (with the
	 * commit token, `position`) or refusal.
	 */
	command<D extends AnyCommandDefinition & { readonly name: CN & keyof C }>(
		command: D
	): Atom.AtomResultFn<ClientInput<C, D["name"]>, ClientSuccess<C, D["name"]>, ClientError<C, D["name"]> | ER>
}

/**
 * The options of {@link client}: the runtime its calls run in, required when
 * they need services (`Api.clientInProcess` needs the store), optional when
 * they need none (`Api.clientHttp`).
 *
 * @since 0.1.0
 * @experimental
 */
export type ClientOptions<C, ER> = [ClientServices<C>] extends [never]
	? [options?: { readonly runtime?: Atom.AtomRuntime<never, ER> | undefined }]
	: [options: { readonly runtime: Atom.AtomRuntime<ClientServices<C>, ER> }]

/**
 * The services a client's calls need beyond the `Scope` every atom gives them.
 *
 * @since 0.1.0
 * @experimental
 */
export type ClientServices<C> = Exclude<ClientRequirements<C, keyof C & string>, Scope.Scope>

/**
 * The store's `SyncStatus` port, by its key: the core exports its class as a
 * type only until the sync code has a package of its own, and a
 * service is looked up by its key.
 */
const SyncStatusPort = Context.Service<SyncStatus, SyncStatus["Service"]>("causalog/SyncStatus")

const valueOf = <A>(answer: Queries.Answer<A>, pendingLocal: number): Value<A> => ({
	value: answer.value,
	position: answer.position,
	pendingLocal,
	provisional: pendingLocal > 0,
})

/** The answer as an atom value, with what the store says of sync. */
const withSync = <A>(
	answer: Queries.Answer<A>,
	sync: Option.Option<SyncStatus["Service"]>
): Effect.Effect<Value<A>, StorageFailure> =>
	Option.match(sync, {
		onNone: () => Effect.succeed(valueOf(answer, 0)),
		onSome: (status) =>
			Effect.map(status.syncProgress(), (tags) =>
				valueOf(
					answer,
					tags.reduce((sum: number, tag: LocalTagStats) => sum + tag.pending + tag.blocked, 0)
				)
			),
	})

/** A query's atoms by their parameters (equal parameters, one atom), one family per query. */
const families = <T extends object>(make: (query: AnyQuery, params: unknown) => T) => {
	const byQuery = new Map<AnyQuery, (params: unknown) => T>()
	return (query: AnyQuery, params: unknown): T => {
		let family = byQuery.get(query)
		if (family === undefined) {
			family = Atom.family((params: unknown) => make(query, params))
			byQuery.set(query, family)
		}
		return family(params)
	}
}

/** A query atom reading `answers`, after the last token of its source. */
const queryAtom = (
	runtime: Atom.AtomRuntime<any, any> | undefined,
	answers: (after: Queries.CommitToken | undefined) => Stream.Stream<Value<unknown>, unknown, any>,
	source: object
) => {
	const token = tokenAtom(source)
	const read = (get: Atom.AtomContext) => answers(Option.getOrUndefined(get(token)))
	return runtime === undefined ? Atom.make(read) : runtime.atom(read)
}

/** A command atom running `run`, leaving its success's position as its source's token. */
const commandAtom = (
	runtime: Atom.AtomRuntime<any, any> | undefined,
	run: (input: unknown) => Effect.Effect<{ readonly position: Position }, unknown, any>,
	source: object
) => {
	const token = tokenAtom(source)
	const fn = (input: unknown, get: Atom.FnContext) =>
		Effect.tap(run(input), (success) => Effect.sync(() => get.set(token, Option.some({ position: success.position }))))
	return runtime === undefined ? Atom.fn(fn) : runtime.fn(fn)
}

/**
 * The atoms of `runtime`: each query watched with the in-process engine over
 * the store the runtime's layer provides, each command run with
 * `Commands.run` in it (the runtime provides the store, the `Actor` and the
 * services the command's `handle` reads).
 *
 * **Example** (A command atom and a query atom over a memory store)
 *
 * ```ts
 * import { Effect, Layer } from "effect"
 * import { Atom, AtomRegistry } from "effect/reactivity"
 * import { Actor } from "causalog"
 * import { Memory } from "causalog/memory"
 * import { Atoms } from "@causalog/atom"
 * import { BookAdded, EverLoaned, library } from "./library.js"
 *
 * // Trusted: every command runs as the test actor, for a local test only
 * const atoms = Atoms.local(Atom.runtime(Layer.mergeAll(Memory.layer(library), Actor.layer(Actor.test()))))
 * export const addBook = atoms.command(BookAdded)
 *
 * export const program = Effect.gen(function* () {
 *   const registry = AtomRegistry.make()
 *   registry.set(addBook, { title: "Middlemarch", isbn: "978-0141439549" })
 *   const added = yield* AtomRegistry.getResult(registry, addBook, { suspendOnWaiting: true })
 *   const everLoaned = atoms.query(EverLoaned, { book: added.ids.bookAdded })
 *   // The watch's first answer: { value: false, pendingLocal: 1, provisional: true }
 *   // (never lent; the memory store's one event is not acknowledged by a hub)
 *   const { value, pendingLocal, provisional } = yield* AtomRegistry.getResult(registry, everLoaned)
 *   registry.dispose()
 *   return { value, pendingLocal, provisional }
 * })
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const local = <R, ER = never>(runtime: Atom.AtomRuntime<R, ER>): Local<R, ER> => {
	const query = families((query, params) =>
		queryAtom(
			runtime,
			(after) =>
				Stream.unwrap(
					Effect.map(Effect.serviceOption(SyncStatusPort), (sync) =>
						Queries.watch(query, params as never, after === undefined ? undefined : { after }).pipe(
							Stream.mapEffect((answer) => withSync(answer, sync))
						)
					)
				),
			runtime
		)
	)
	return {
		runtime,
		query: (q: AnyQuery, params: unknown) => query(q, params),
		command: (command: AnyCommandDefinition) =>
			commandAtom(runtime, (input) => Commands.run(command, input as never), runtime),
	} as never
}

/**
 * The atoms of `client`, a client of `api` (`Api.clientHttp(api, …)` or
 * `Api.clientInProcess(api)`): each query through the client's
 * `<name>.watch`, each command through its procedure, run in `runtime` when
 * the client's calls need services. A query or command `api` does not
 * expose, or the client does not hold, is a type error.
 *
 * **Example** (The atoms of an in-process client of the Api)
 *
 * ```ts
 * import { Effect, Layer } from "effect"
 * import { Atom, AtomRegistry } from "effect/reactivity"
 * import { Actor } from "causalog"
 * import { Memory } from "causalog/memory"
 * import { Api } from "@causalog/api"
 * import { Atoms } from "@causalog/atom"
 * import { BookAdded, EverLoaned, Library, commands, library, queries } from "./library.js"
 *
 * const LibraryApi = Api.make(Library, { expose: { commands, queries } })
 * // The in-process client's calls need the store; trusted: they run as the test actor, for a local test only
 * const runtime = Atom.runtime(Layer.mergeAll(Memory.layer(library), Actor.layer(Actor.test())))
 * const atoms = Atoms.client(LibraryApi, Api.clientInProcess(LibraryApi), { runtime })
 *
 * export const program = Effect.gen(function* () {
 *   const registry = AtomRegistry.make()
 *   const addBook = atoms.command(BookAdded)
 *   registry.set(addBook, { title: "Middlemarch", isbn: "978-0141439549" })
 *   const added: Api.SuccessOf<typeof BookAdded> = yield* AtomRegistry.getResult(registry, addBook, {
 *     suspendOnWaiting: true
 *   })
 *   const everLoaned = atoms.query(EverLoaned, { book: added.ids.bookAdded })
 *   // The watch's first answer: false, never lent (pendingLocal is 0 through a client)
 *   const answer = yield* AtomRegistry.getResult(registry, everLoaned)
 *   registry.dispose()
 *   return answer.value
 * })
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const client = <A extends Exposing, C extends Client, ER = never>(
	api: A,
	client: C,
	...[options]: ClientOptions<C, ER>
): ClientAtoms<C, A["exposed"]["commands"][number], A["exposed"]["queries"][number], ER> => {
	const runtime = options?.runtime as Atom.AtomRuntime<any, any> | undefined
	const query = families((query, params) => {
		const watch = client[`${query.name}.watch`] as (input: unknown) => Stream.Stream<Queries.Answer<unknown>>
		return queryAtom(
			runtime,
			(after) =>
				Stream.map(watch({ params, ...(after === undefined ? {} : { after: after.position }) }), (answer) =>
					valueOf(answer, 0)
				),
			client
		)
	})
	return {
		query: (q: AnyQuery, params: unknown) => query(q, params),
		command: (command: AnyCommandDefinition) =>
			commandAtom(
				runtime,
				(input) => (client[command.name] as (input: unknown) => Effect.Effect<{ readonly position: Position }>)(input),
				client
			),
	} as never
}
