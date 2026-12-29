/**
 * The RPC procedures of an `Api`: one per exposed command and query,
 * their wire schemas, and the handlers that run them against the store.
 *
 * A command's procedure takes the command's *encoded* input (what `execute`
 * takes) and decodes it in the handler, at the server's boundary, so every
 * decode failure of the input reaches the caller as the core's `InputInvalid`
 * (400 in the error catalogue), the same error `Commands.run` gives in
 * process. Its failures are what `Commands.run` fails with: a refusal, tagged
 * by the name its requirement gave `refuse` (one the command declares, so a
 * client catches it by that name), `InputInvalid`, `AppendConflicted`,
 * `DraftPayloadInvalid`, `ChainRefUnresolved`,
 * `PayloadNotCanonical`, and `StorageUnreachable` or
 * `StorageBusy` (503, retryable) when the store cannot do the work now. A
 * statement the store rejected (`StorageRejected`) and any defect reach the
 * caller as a defect with no detail (500); its cause is logged on the server.
 * An `Api` made with `debug: true` keeps their detail in the defect, for
 * development.
 *
 * A query's procedure takes the query's parameters through their own schema
 * (the client encodes them, the server decodes them) and answers with the
 * value and its position (`{ value, position }`: the store position it read up to), or fails with `QueryBoundExceeded` (422) when the
 * query has a `bound`, no materialisation policy, and its fold would read more
 * events than the bound. A query whose fold is data (a reducer, a `list` of
 * selectors) carries its answer's schema (`Query.answer`, DR-77), which
 * encodes the value (an `Option` as `null`); any other answer travels as it
 * is: over HTTP it must be a JSON value.
 *
 * Each exposed query also has a watch procedure, `<name>.watch`: a
 * stream of answers (`Queries.watch`), the first at the store's head, then one
 * each time an append changes what the query reads. It takes the query's
 * parameters as `params`, with `after` (a commit token's position:
 * read-your-writes) and `from` (the position of the last answer the caller
 * holds: resume). Its stream fails with `StorageUnreachable` or `StorageBusy`, or
 * `PositionAhead` / `PositionFromAnotherInstance` (409) for a position the
 * store refuses.
 *
 * @module
 */
import { Context, Effect, Result, Schema as S, Stream } from "effect"
import { Rpc } from "effect/rpc"
import {
	AppendConflicted,
	AuthenticationUnavailable,
	ChainRefUnresolved,
	DraftPayloadInvalid,
	InputInvalid,
	Queries,
	Model,
	QueryBoundExceeded,
	Registry,
	StorageBusy,
	StorageUnreachable,
	Unauthenticated,
} from "causalog"
import {
	Position,
	PositionAhead,
	PositionFromAnotherInstance,
} from "causalog/store"
import { describeQuery, ErrorCatalogue, PayloadNotCanonical } from "causalog/store"

import type {
	StorageFailure,
	CommandDefinition,
	Commands,
	EventStore,
	Requirement,
} from "causalog"
import type { RpcSchema } from "effect/rpc"
import type {
	AppendResult,
	EventStoreReader,
} from "causalog/store"
import type { QueryRegistry } from "causalog/store"
import type { AnyCommandDefinition } from "causalog"

/** Any query of a model. */
export type AnyQuery = QueryRegistry.AnyQuery
type ParamsOf<Q> = QueryRegistry.ParamsOf<Q>
type AnswerOf<Q> = QueryRegistry.AnswerOf<Q>

/**
 * A query's description as the Api shows it (OpenAPI operation, MCP tool): its one sentence, then its
 * sources and fold printed as Cypher/GQL (`Query.toCypher`) in a fenced block.
 */
export const queryDescription = (query: AnyQuery): string =>
	`${query.description}\n\n\`\`\`cypher\n${describeQuery(query)}\n\`\`\``

// --- Errors of the surface ---

/**
 * A requirement's refusal tagged by one of the names `E`: the same error as in process (`Requirement.RefusalOf`).
 *
 * @since 0.1.0
 * @public
 */
export type Refusal<E extends string> = Requirement.RefusalOf<E>

/**
 * How the request-context middleware may refuse a request: the
 * credential is bad (`Unauthenticated`, 401) or the identity provider could
 * not be reached (`AuthenticationUnavailable`, 503). Every procedure can fail
 * with them.
 *
 * @since 0.1.0
 * @public
 */
export type RequestError = Unauthenticated | AuthenticationUnavailable

/** {@link RequestError} on the wire. */
export const requestErrors: readonly [
	typeof Unauthenticated,
	typeof AuthenticationUnavailable,
] = [Unauthenticated, AuthenticationUnavailable]

/**
 * Every error tag an `Api`'s procedures can fail with.
 *
 * @since 0.1.0
 * @public
 */
export type WireError =
	| Requirement.Refusal
	| InputInvalid
	| AppendConflicted
	| DraftPayloadInvalid
	| ChainRefUnresolved
	| PayloadNotCanonical
	| StorageUnreachable
	| StorageBusy
	| RequestError

/**
 * The kit's refusals (`isRefusal`, `AnyRefusal`), which read no registry: the
 * wire meets the refusals of any model.
 */
export const refusals: Pick<Model.Kit<Registry.Any>["Requirement"], "isRefusal" | "AnyRefusal"> =
	Model.kit(Registry.define({})).Requirement

/** A refusal as tagged JSON decodes it: a tag the catalogue does not list, with a `requirement` and `others`. */
const looksRefused = (error: { readonly _tag: string }): boolean => {
	const fields = error as { readonly requirement?: unknown; readonly others?: unknown }
	return typeof fields.requirement === "string" && Array.isArray(fields.others)
}

/**
 * The HTTP status the error catalogue (DR-10) gives an error tag, for a
 * surface that answers with HTTP statuses: a requirement's refusal the
 * refusals' row's (`CommandRefused`, 409), whether it is a refusal's class
 * or the plain object a client decoded for a refusal its model does not
 * declare; 500 for a tag it does not list.
 *
 * **Example** (The status of an error tag)
 *
 * ```ts
 * import { httpStatusOf } from "@causalog/api"
 *
 * const refused = { _tag: "BookAlreadyLoaned", requirement: "BookIsAvailable", others: [] }
 *
 * export const statuses = [
 *   httpStatusOf({ _tag: "InputInvalid" }), // 400
 *   httpStatusOf({ _tag: "Unauthenticated" }), // 401
 *   httpStatusOf({ _tag: "StorageUnreachable" }), // 503
 *   httpStatusOf(refused), // 409: a refusal, as a client decoded it
 *   httpStatusOf({ _tag: "NoSuchTag" }), // 500: not in the catalogue
 * ]
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const httpStatusOf = (error: { readonly _tag: string }): number => {
	const listed = (ErrorCatalogue as Record<string, { readonly http: number } | undefined>)[error._tag]
	if (refusals.isRefusal(error) || (listed === undefined && looksRefused(error)))
		return ErrorCatalogue.CommandRefused.http
	return listed?.http ?? 500
}

// --- Types of the procedures ---

/** The names of the commands in `CR` (a model's `commands`, by name). */
export type CommandName<CR> = keyof CR & string

/** Command `N` of `CR`. */
type DefinitionIn<CR, N extends CommandName<CR>> = CR[N] extends AnyCommandDefinition ? CR[N] : never

/**
 * What a client sends to the command `D`: its input, encoded (an id as its
 * string), not the decoded input `handle` gets (`Commands.InputOf`).
 *
 * @since 0.1.0
 * @public
 */
export type InputOf<D extends AnyCommandDefinition> = S.Codec.Encoded<D["inputSchema"]>

/**
 * What the command `D` answers over the wire: the ids it appended, by name and
 * in chain order, its position and its reply. Written out field by field, so a
 * hover or an error prints the fields, not the model.
 *
 * @since 0.1.0
 * @public
 */
export type SuccessOf<D extends AnyCommandDefinition> =
	D extends CommandDefinition<infer EReg, any, infer Named, infer Reply, any, string, any, string>
		? {
				/** The chain's named events' ids, by the name given in the chain. */
				readonly ids: AppendResult<EReg, Named>["ids"]
				/** Every id of the chain, in chain order. */
				readonly all: AppendResult<EReg, Named>["all"]
				/** The ids this run stored, in chain order (the rest were already held). */
				readonly appended: AppendResult<EReg, Named>["appended"]
				readonly position: Position
				readonly reply: Reply
			}
		: never

/**
 * How the command `D` fails over the wire: the refusals its requirements
 * declare, by name, and the surface's errors. A client's call adds
 * `RpcClientError`. (A resolved conditional, so a hover or an error prints the
 * union's members, not this alias of the model.)
 *
 * @since 0.1.0
 * @public
 */
export type FailureOf<D extends AnyCommandDefinition> = D extends unknown
	? ([Commands.RefusalsOf<D>] extends [never] ? never : Refusal<Commands.RefusalsOf<D>>) | CommandErrors
	: never

/** The errors any command may fail with over the wire, besides its refusals. */
type CommandErrors =
	| InputInvalid
	| AppendConflicted
	| DraftPayloadInvalid
	| ChainRefUnresolved
	| PayloadNotCanonical
	| StorageUnreachable
	| StorageBusy
	| RequestError

/**
 * What command `N` answers: the ids it appended, its position and its reply ({@link SuccessOf}).
 *
 * @since 0.1.0
 * @public
 */
export type CommandResult<CR, N extends CommandName<CR>> = SuccessOf<DefinitionIn<CR, N>>

/**
 * How command `N` fails: its declared refusals and the surface's errors ({@link FailureOf}).
 *
 * @since 0.1.0
 * @public
 */
export type CommandFailure<CR, N extends CommandName<CR>> = FailureOf<DefinitionIn<CR, N>>

/** The services command `N`'s `handle` reads. */
export type CommandServices<CR, N extends CommandName<CR>> =
	DefinitionIn<CR, N> extends CommandDefinition<any, any, any, any, infer R, string, any, string>
		? R
		: never

/** A wire schema whose type, and constructor input, is `T`. */
export type Typed<T> = S.Codec<T, unknown> & { readonly "~type.make.in": T }

/**
 * The procedure of command `N`: its encoded input in, its result or failure out.
 *
 * @since 0.1.0
 * @public
 */
export type CommandRpc<CR, N extends CommandName<CR>> = Rpc.Rpc<
	N,
	Typed<InputOf<DefinitionIn<CR, N>>>,
	S.Codec<CommandResult<CR, N>, unknown>,
	S.Codec<CommandFailure<CR, N>, unknown>
>

/**
 * The procedure of query `Q`: its parameters in, its answer out.
 *
 * @since 0.1.0
 * @public
 */
export type QueryRpc<Q extends AnyQuery> = Rpc.Rpc<
	Q["name"],
	Typed<ParamsOf<Q>>,
	S.Codec<Queries.Answer<AnswerOf<Q>>, unknown>,
	S.Codec<QueryError, unknown>
>

/**
 * How a query fails: parameters that do not fit its schema, its store, its bound, or the request refused (see
 * {@link RequestError}).
 */
export type QueryError = InputInvalid | StorageUnreachable | StorageBusy | QueryBoundExceeded | RequestError

/** The name of query `N`'s watch procedure. */
export type WatchName<N extends string> = `${N}.watch`

/** What a watch takes: the query's parameters, and where its answers start. */
export interface WatchPayload<P> {
	/** The query's parameters. */
	readonly params: P
	/** Read-your-writes: a commit token's position; every answer includes the writes it names. */
	readonly after?: Position | undefined
	/** Resume: the position of the last answer the caller holds; the first answer waits for a change after it. */
	readonly from?: Position | undefined
}

/** How a watch's stream fails. */
export type WatchError =
	| InputInvalid
	| StorageUnreachable
	| StorageBusy
	| PositionAhead
	| PositionFromAnotherInstance
	| RequestError

/** The watch procedure of query `Q`: its parameters in, a stream of its answers out. */
export type QueryWatchRpc<Q extends AnyQuery> = Rpc.Rpc<
	WatchName<Q["name"]>,
	Typed<WatchPayload<ParamsOf<Q>>>,
	RpcSchema.Stream<S.Codec<Queries.Answer<AnswerOf<Q>>, unknown>, S.Codec<WatchError, unknown>>,
	typeof S.Never
>

// --- Procedures ---

/** How any command fails on the wire besides its refusals: the catalogue's tags it can answer with. */
export const commandFailure: S.Union<
	readonly [
		typeof InputInvalid,
		typeof AppendConflicted,
		typeof DraftPayloadInvalid,
		typeof ChainRefUnresolved,
		typeof PayloadNotCanonical,
		typeof StorageUnreachable,
		typeof StorageBusy,
		typeof Unauthenticated,
		typeof AuthenticationUnavailable,
	]
> = S.Union([
	InputInvalid,
	AppendConflicted,
	DraftPayloadInvalid,
	ChainRefUnresolved,
	PayloadNotCanonical,
	StorageUnreachable,
	StorageBusy,
	Unauthenticated,
	AuthenticationUnavailable,
])

/**
 * The refusals command `definition`'s requirements give, one schema class per
 * name (the first `refuse` made for it), in declaration order.
 */
export const refusalsOf = (definition: AnyCommandDefinition): ReadonlyArray<S.Top> => {
	const byTag = new Map<string, S.Top>()
	for (const refusal of definition.requirementErrors)
		if (!byTag.has(refusal.tag)) byTag.set(refusal.tag, refusal as unknown as S.Top)
	return [...byTag.values()]
}

/**
 * How command `definition` fails on the wire: its refusals, then
 * {@link commandFailure}'s tags, then any other refusal
 * (`Requirement.AnyRefusal`). So a client whose model is older than the
 * server's still decodes a refusal it does not declare, as a plain object
 * with the refusal's tag and fields, never as a defect.
 */
export const commandFailureOf = (definition: AnyCommandDefinition): S.Top =>
	S.Union([...refusalsOf(definition), ...commandFailure.members, refusals.AnyRefusal])

/** How a query fails on the wire. */
export const queryFailure: S.Union<
	readonly [
		typeof InputInvalid,
		typeof StorageUnreachable,
		typeof StorageBusy,
		typeof QueryBoundExceeded,
		typeof Unauthenticated,
		typeof AuthenticationUnavailable,
	]
> = S.Union([
	InputInvalid,
	StorageUnreachable,
	StorageBusy,
	QueryBoundExceeded,
	Unauthenticated,
	AuthenticationUnavailable,
])

/**
 * What a command answers on the wire: its chain's ids (`ids` by the name given
 * in the chain, `all` in chain order, `appended` those this call stored), its
 * position and its reply.
 */
export const commandSuccess = (definition: AnyCommandDefinition) =>
	S.Struct({
		ids: S.Record(S.String, S.String),
		all: S.Array(S.String),
		appended: S.Array(S.String),
		position: Position,
		reply: definition.replySchema ?? S.optional(S.Undefined),
	})

/**
 * What a query answers on the wire: its value, encoded by its answer schema
 * when it has one (any JSON value otherwise), and its position: the store
 * position it read up to.
 */
export const querySuccess = (query?: AnyQuery) =>
	S.Struct({ value: (query?.answer as S.Codec<unknown, unknown> | undefined) ?? S.Unknown, position: Position })

/** The procedure of a command (runtime; `CommandRpc` is its type). */
export const commandRpc = (definition: AnyCommandDefinition): Rpc.Any =>
	Rpc.make(definition.name, {
		payload: S.Unknown,
		success: commandSuccess(definition),
		error: commandFailureOf(definition),
	})

/** The procedure of a query (runtime; `QueryRpc` is its type). */
export const queryRpc = (query: AnyQuery): Rpc.Any =>
	Rpc.make(query.name, {
		payload: query.params,
		success: querySuccess(query),
		error: queryFailure,
	})

/** The name of a query's watch procedure: `<name>.watch`. */
export const watchName = <N extends string>(name: N): WatchName<N> => `${name}.watch`

/** How a watch's stream fails on the wire. */
export const watchFailure: S.Union<
	readonly [
		typeof InputInvalid,
		typeof StorageUnreachable,
		typeof StorageBusy,
		typeof PositionAhead,
		typeof PositionFromAnotherInstance,
		typeof Unauthenticated,
		typeof AuthenticationUnavailable,
	]
> = S.Union([
	InputInvalid,
	StorageUnreachable,
	StorageBusy,
	PositionAhead,
	PositionFromAnotherInstance,
	Unauthenticated,
	AuthenticationUnavailable,
])

/** What a query's watch takes on the wire: its parameters, and `after` / `from` positions. */
export const watchPayload = (query: AnyQuery) =>
	S.Struct({ params: query.params, after: S.optional(Position), from: S.optional(Position) })

/** The watch procedure of a query (runtime; `QueryWatchRpc` is its type). */
export const queryWatchRpc = (query: AnyQuery): Rpc.Any =>
	Rpc.make(watchName(query.name), {
		payload: watchPayload(query),
		success: querySuccess(query),
		error: watchFailure,
		stream: true,
	})

// --- Handlers ---

/** The storage failures' tags, as `catchTag` takes them. */
const storageTags = ["StorageUnreachable", "StorageBusy", "StorageRejected"] as const

/**
 * The tags a read fails with when an event stored before an added backlink
 * cannot be migrated, or a stored row does not decode: defects of the
 * deployment (the error catalogue), answered with no detail.
 */
const readDefectTags = [
	"BacklinkMigrationThrew",
	"BacklinkMigrationAnswerRejected",
	"StoredTagUndeclared",
	"StoredPayloadUndecodable",
] as const

/**
 * A query's reads, beyond {@link readDefectTags}: a migration that reads a
 * stored past lacking a parent or a required backlink, which no append writes.
 */
const queryDefectTags = [...readDefectTags, "BacklinkMissing", "CausalParentMissing"] as const

/** A read's defect, as the caller sees it: a defect, logged and sent with no detail by `withoutDefectDetail`. */
const readDefect = (failure: { readonly _tag: string }): Effect.Effect<never> => Effect.die(failure)

/**
 * A storage failure as the caller sees it: `StorageUnreachable` and
 * `StorageBusy` keep their tag (503, retryable), without the store's detail; a
 * `StorageRejected` is logged on the server and answered as a defect with no
 * detail, so no statement's text leaves it. With `debug` (an `Api` made with
 * `debug: true`), the defect is the `StorageRejected` itself.
 */
const storageForCaller =
	(debug: boolean) =>
	(failure: StorageFailure): Effect.Effect<never, StorageUnreachable | StorageBusy> =>
		failure._tag === "StorageRejected"
			? Effect.logError("@causalog/api: the store rejected a statement", failure).pipe(
					Effect.andThen(Effect.die(debug ? failure : "Internal error"))
				)
			: Effect.fail(
					failure._tag === "StorageUnreachable"
						? new StorageUnreachable({ message: "The store is unreachable." })
						: new StorageBusy({ message: "The store is busy." })
				)

/**
 * Logs a defect's cause on the server and answers with a defect of no detail; with `debug`, with the defect
 * itself.
 */
export const withoutDefectDetail =
	(debug = false) =>
	<A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
		Effect.catchDefect(self, (defect) =>
			Effect.logError("@causalog/api: a procedure died", defect).pipe(
				Effect.andThen(Effect.die(debug ? defect : "Internal error"))
			)
		)

/** The key of the actor's slot (`causalog`'s `Actor`), as a missing service names it. */
const actorKey = "causalog/Actor"

/**
 * What a command whose handler reads the actor dies with when nothing
 * provides it: its name, and the two ways to provide one (`debug: true`
 * carries it to the wire; without it the caller reads no detail).
 */
const actorUnprovided =
	(command: string) =>
	<A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
		Effect.catchDefect(self, (defect) =>
			Effect.die(
				Context.isServiceNotFoundError(defect) && defect.key === actorKey
					? new Error(
							`command ${command} reads the actor, and nothing provides it: serve the Api with ` +
								"Api.withAuthentication or Api.withRequestContext, or provide Actor.layer with the services"
						)
					: defect
			)
		)

/** Runs a command for its procedure: the domain result as success or a wire error. */
export const commandHandler =
	(definition: AnyCommandDefinition, debug = false) =>
	(input: unknown): Effect.Effect<unknown, WireError, EventStore> =>
		definition.execute(input).pipe(
			Effect.catchTag(storageTags, storageForCaller(debug)),
			Effect.catchTag(readDefectTags, readDefect),
			Effect.flatMap(
				Result.match({
					onSuccess: (success) => Effect.succeed(success),
					// A refusal, `AppendConflicted` and `InputInvalid` reach the caller as they are.
					onFailure: (error): Effect.Effect<never, WireError> => Effect.fail(error),
				})
			),
			actorUnprovided(definition.name),
			withoutDefectDetail(debug)
		) as Effect.Effect<unknown, WireError, EventStore>

/**
 * Plans a command for its planner (`CommandDefinition.plan`): what a run
 * would append, as success, or the refusal a run would answer, as a wire
 * error. Nothing is appended. The approval flow's first half (`Api.layerMcp`'s `confirm`).
 */
export const planHandler =
	(definition: AnyCommandDefinition, debug = false) =>
	(input: unknown): Effect.Effect<unknown, WireError, EventStore> =>
		definition.plan(input).pipe(
			Effect.catchTag(storageTags, storageForCaller(debug)),
			Effect.catchTag(readDefectTags, readDefect),
			Effect.flatMap(
				Result.match({
					onSuccess: (plan) => Effect.succeed(plan),
					// A refusal, `AppendConflicted` and `InputInvalid` reach the caller as they are.
					onFailure: (error): Effect.Effect<never, WireError> => Effect.fail(error),
				})
			),
			actorUnprovided(definition.name),
			withoutDefectDetail(debug)
		) as Effect.Effect<unknown, WireError, EventStore>

/**
 * Appends a plan a person approved, for `Api.confirm` (`CommandDefinition.runPlan`,
 * DR-80): its payload is `{ input, plan, onAppend? }`, `onAppend` running
 * just before the append starts. Exactly the plan's events, or a
 * refusal: `PlanChanged` (the run drafts other events, or the store moved
 * under the plan's reads), or a run's refusal as a wire error.
 */
export const planRunHandler =
	(definition: AnyCommandDefinition, debug = false) =>
	(payload: unknown): Effect.Effect<unknown, WireError | Commands.PlanChanged, EventStore> => {
		const { input, plan, onAppend } = payload as {
			readonly input: unknown
			readonly plan: Commands.CommandPlan
			readonly onAppend?: Effect.Effect<void>
		}
		return definition.runPlan(input, plan, onAppend === undefined ? {} : { onAppend }).pipe(
			Effect.catchTag(storageTags, storageForCaller(debug)),
			Effect.catchTag(readDefectTags, readDefect),
			Effect.flatMap(
				Result.match({
					onSuccess: (success) => Effect.succeed(success),
					// `PlanChanged`, a refusal, `AppendConflicted` and `InputInvalid` reach the caller as they are.
					onFailure: (error): Effect.Effect<never, WireError | Commands.PlanChanged> => Effect.fail(error),
				})
			),
			actorUnprovided(definition.name),
			withoutDefectDetail(debug)
		) as Effect.Effect<unknown, WireError | Commands.PlanChanged, EventStore>
	}

/**
 * Answers a query for its procedure. A query refused beyond its bound fails
 * with `QueryBoundExceeded` as it is (422 in the error catalogue).
 */
export const queryHandler =
	(query: AnyQuery, debug = false) =>
	(params: unknown): Effect.Effect<unknown, QueryError, EventStoreReader> =>
		Queries.run(query as never, params as never).pipe(
			Effect.catchTag(storageTags, storageForCaller(debug)),
			Effect.catchTag(queryDefectTags, readDefect),
			// The answer's position is the store's own head: never another instance's.
			Effect.catchTag("PositionFromAnotherInstance", (e) => Effect.die(e)),
			withoutDefectDetail(debug)
		)

/** `withoutDefectDetail` for a stream: a defect is logged and reaches the caller with no detail (with `debug`, as it is). */
export const streamWithoutDefectDetail =
	(debug = false) =>
	<A, E, R>(self: Stream.Stream<A, E, R>): Stream.Stream<A, E, R> =>
		Stream.catchDefect(self, (defect) =>
			Stream.fromEffect(
				Effect.logError("@causalog/api: a procedure died", defect).pipe(
					Effect.andThen(Effect.die(debug ? defect : "Internal error"))
				)
			)
		)

/** Watches a query for its watch procedure: its answers as they change. */
export const watchHandler =
	(query: AnyQuery, debug = false) =>
	(payload: unknown): Stream.Stream<unknown, WatchError, EventStoreReader> => {
		const { params, after, from } = payload as WatchPayload<unknown>
		return Queries.watch(query as never, params as never, {
			...(after === undefined ? {} : { after: { position: after } }),
			...(from === undefined ? {} : { from }),
		}).pipe(
			Stream.catchTag(storageTags, (failure) => Stream.fromEffect(storageForCaller(debug)(failure))),
			Stream.catchTag(queryDefectTags, (failure) => Stream.fromEffect(readDefect(failure))),
			streamWithoutDefectDetail(debug)
		)
	}
