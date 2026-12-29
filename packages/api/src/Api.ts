/**
 * `Api`: the commands and queries of a model a client may
 * reach, and the three surfaces that serve them: plain HTTP with an OpenAPI
 * document, Effect RPC, and MCP tools for agents. Nothing is exposed by
 * default (DR-10): a command or query is reachable only when `expose` lists
 * it, by value: the definitions themselves, as the model lists them.
 *
 *     const Library = Model.make("Library", { events, commands: [LoanBook, ReturnBook], queries: [LoansOfBook] })
 *     const LibraryApi = Api.make(Library, {
 *       expose: { commands: [LoanBook], queries: [LoansOfBook] },
 *     })
 *
 *     Api.layerHttp(LibraryApi)                 // the HTTP endpoints and /openapi.json on a host's HttpRouter
 *     Api.layerRpc(LibraryApi)                  // the RPC group at /rpc (what `clientHttp` calls)
 *     Api.layerMcp(LibraryApi)                  // the tools at /mcp, for agents
 *     Api.layer(LibraryApi)                     // all three; `{ http: false }` and the like leave one out
 *     Api.toWebHandler(LibraryApi, storeLayer)  // one `fetch` serving all three
 *     Api.withRequestContext(LibraryApi, ctx)   // the services handlers read, built per request
 *     Api.withAuthentication(LibraryApi, { provider })   // the `Actor` from the `Authentication` port
 *     Api.tap(LibraryApi, { command })          // a hook on each command's success, on every surface
 *     Api.layerHandlers(LibraryApi)             // the RPC group's handlers as a layer, for a host of its own
 *     Api.clientHttp(LibraryApi, { baseUrl })   // a typed client over HTTP (RPC)
 *     Api.clientInProcess(LibraryApi)           // the same client, calling the handlers
 *     Api.confirm(LibraryApi, id)               // append a proposal an agent's tool made (`tools: { confirm }`)
 *
 * `LibraryApi.group` is its RPC group (one procedure per exposed command and
 * query, and a `<name>.watch` stream per exposed query), and
 * `Api.layerHandlers(LibraryApi)` the layer that runs them against the store.
 *
 * The model is a `Model` (`Model.make`). `access` (authorization)
 * comes later.
 *
 * @since 0.1.0
 * @public
 * @module
 */
import { Data, Effect, Layer } from "effect"
import { HttpRouter } from "effect/http"
import { RpcGroup, RpcSerialization, RpcServer } from "effect/rpc"

import { layerMcp } from "./Ai.js"
import { layerHttp } from "./Http.js"
import { internal, internalOf, makeInternal } from "./Internal.js"
import { authenticated, provideRequestContext, provideRequestContextStream } from "./Middleware.js"
import {
	commandHandler,
	planHandler,
	planRunHandler,
	commandRpc,
	queryHandler,
	queryRpc,
	queryWatchRpc,
	watchHandler,
	watchName,
} from "./Rpc.js"

import type { AuthenticatedOptions, Handler, RequestContext, StreamHandler } from "./Middleware.js"
import type { CommandName, CommandRpc, CommandServices, QueryRpc, QueryWatchRpc } from "./Rpc.js"
import type { Cause } from "effect"
import type { McpOptions, ProposalsOf, ToolkitOptions } from "./Ai.js"
import type { HttpOptions } from "./Http.js"
import type { Rpc } from "effect/rpc"
import type { AnyQuery } from "./Rpc.js"
import type { Actor, Authentication, EventStore, Model } from "causalog"
import type { EventStoreReader, Position } from "causalog/store"
import type { Internal } from "./Internal.js"

/**
 * What an `Api` is made from: any `Model`.
 *
 * @since 0.1.0
 * @public
 */
export type AnyModel = Model.Model

/**
 * The names of the queries `Qs` (a model's `queries`).
 *
 * @since 0.1.0
 * @public
 */
export type QueryName<Qs extends ReadonlyArray<AnyQuery>> = Qs[number]["name"]

/**
 * Query `N` of the queries `Qs`.
 *
 * @since 0.1.0
 * @public
 */
export type QueryOf<Qs extends ReadonlyArray<AnyQuery>, N extends QueryName<Qs>> = Extract<
	Qs[number],
	{ readonly name: N }
>

/**
 * The commands and queries to expose, by value (the definitions the model
 * lists); each list defaults to none.
 *
 * @since 0.1.0
 * @public
 */
export interface Expose<Cs extends ReadonlyArray<{ readonly name: string }>, Qs extends ReadonlyArray<AnyQuery>> {
	readonly commands?: Cs
	readonly queries?: Qs
}

/**
 * The procedures of an `Api` exposing commands `CN` of `CR` and queries `QN`
 * of `Qs`: one per command and query, and a watch per query.
 *
 * @since 0.1.0
 * @public
 */
export type Rpcs<
	CR,
	Qs extends ReadonlyArray<AnyQuery>,
	CN extends CommandName<CR>,
	QN extends QueryName<Qs>,
> =
	| { readonly [N in CN]: CommandRpc<CR, N> }[CN]
	| { readonly [N in QN]: QueryRpc<QueryOf<Qs, N>> }[QN]
	| { readonly [N in QN]: QueryWatchRpc<QueryOf<Qs, N>> }[QN]

/** The services the handlers of an `Api` need, before middleware: the store and the exposed commands' own. */
type HandlerServices<CR, CN extends CommandName<CR>> =
	| EventStore
	| EventStoreReader
	| { readonly [N in CN]: CommandServices<CR, N> }[CN]

/**
 * An `Api` of model `M` exposing commands `CN` and queries `QN`, whose
 * request-context middleware provides services `P` and needs services `PR`.
 *
 * @since 0.1.0
 * @public
 */
export interface Api<
	M extends AnyModel,
	CN extends CommandName<M["commands"]>,
	QN extends QueryName<M["queries"]>,
	P = never,
	PR = never,
> {
	readonly _tag: "Api"
	readonly model: M
	/** Whether internal errors keep their detail on the wire (`make`'s `debug`): for development only. */
	readonly debug: boolean
	/** The exposed names, in the order given. */
	readonly exposed: { readonly commands: ReadonlyArray<CN>; readonly queries: ReadonlyArray<QN> }
	/** One procedure per exposed command and query, named as it is. */
	readonly group: RpcGroup.RpcGroup<Rpcs<M["commands"], M["queries"], CN, QN>>
	/**
	 * The handlers of `group`, which the `Api` keeps to itself: `layerHandlers`
	 * gives them as a layer, run against the store, with the services the
	 * request-context middleware provides built per request.
	 */
	readonly [internal]: Internal<
		Rpc.ToHandler<Rpcs<M["commands"], M["queries"], CN, QN>>,
		Exclude<HandlerServices<M["commands"], CN>, P> | PR
	>
}

/**
 * Any `Api`.
 *
 * @since 0.1.0
 * @public
 */
export interface Any {
	readonly _tag: "Api"
	readonly model: AnyModel
	readonly debug: boolean
	readonly exposed: { readonly commands: ReadonlyArray<string>; readonly queries: ReadonlyArray<string> }
	readonly group: RpcGroup.RpcGroup<any>
	readonly [internal]: Internal
}

/**
 * The services an `Api`'s handlers need: the store, and the services the exposed
 * commands' handlers read that its middleware does not provide, with the middleware's own.
 * What `toWebHandler`'s layer provides, and what `clientInProcess`'s calls need.
 *
 * @since 0.1.0
 * @public
 */
export type Services<A extends Any> = A[typeof internal] extends Internal<any, infer R> ? R : never

/**
 * What {@link make} found wrong with what it was asked to expose, in words.
 *
 * @since 0.1.0
 * @public
 */
export class ApiInvalid extends Data.TaggedError("ApiInvalid")<{
	readonly model: string
	readonly problems: ReadonlyArray<string>
}> {
	override get message(): string {
		return `Api.make over the model "${this.model}": ${this.problems.join("; ")}.`
	}
}

/**
 * Options of {@link make}.
 *
 * @since 0.1.0
 * @public
 */
export interface MakeOptions<Cs extends ReadonlyArray<{ readonly name: string }>, Qs extends ReadonlyArray<AnyQuery>> {
	/** The commands and queries a client may reach, by value; none unless listed. */
	readonly expose: Expose<Cs, Qs>
	/**
	 * Keep the detail of an internal error on the wire: a defect's text and a
	 * statement the store rejected (`StorageRejected`) reach the caller in the
	 * 500 answer and the RPC defect. For development: off unless `true`, so no
	 * detail leaves a server by default.
	 */
	readonly debug?: boolean
}

/**
 * An `Api` exposing the given commands and queries of `model`, and only
 * those, by value: `expose: { commands: [LoanBook], queries: [OpenLoans] }`.
 * It throws one {@link ApiInvalid} listing every problem: a definition the
 * model does not hold (by name), one of the model's name that is another
 * definition (made twice: expose the one `Model.make` lists), one given
 * twice, or a command and a query of the same name (counting each query's
 * `<name>.watch`).
 *
 * **Example** (Exposing some of a model's commands and queries)
 *
 * ```ts
 * import { Api } from "@causalog/api"
 * import { Library, LoanBook, LoansOfBook, ReturnBook } from "./library.js"
 *
 * // A desk's Api: lending and returns, and a book's loans. `BookAdded` is not reachable.
 * export const DeskApi = Api.make(Library, {
 *   expose: { commands: [LoanBook, ReturnBook], queries: [LoansOfBook] },
 * })
 *
 * // ["LoanBook", "ReturnBook"]
 * export const exposed = DeskApi.exposed.commands
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const make = <
	M extends AnyModel,
	const Cs extends ReadonlyArray<M["commands"][CommandName<M["commands"]>]> = readonly [],
	const Qs extends ReadonlyArray<M["queries"][number]> = readonly [],
>(
	model: M,
	options: MakeOptions<Cs, Qs>
): Api<M, Cs[number]["name"] & CommandName<M["commands"]>, Qs[number]["name"] & QueryName<M["queries"]>> => {
	const debug = options.debug === true
	const commandsGiven: ReadonlyArray<{ readonly name: string }> = options.expose.commands ?? []
	const queriesGiven: ReadonlyArray<AnyQuery> = options.expose.queries ?? []
	const commandNames = commandsGiven.map((definition) => definition.name)
	const queryNames = queriesGiven.map((query) => query.name)
	const problems: Array<string> = []
	const seen = new Set<string>()
	const twice = new Set<string>()
	for (const name of [...commandNames, ...queryNames, ...queryNames.map(watchName)]) {
		if (seen.has(name) && !twice.has(name)) {
			problems.push(`"${name}" is exposed twice; list it once`)
			twice.add(name)
		}
		seen.add(name)
	}
	const commands = commandsGiven.flatMap((given) => {
		const definition = Object.hasOwn(model.commands, given.name) ? model.commands[given.name] : undefined
		if (definition === undefined)
			problems.push(`the model has no command "${given.name}"; list it in Model.make's commands to expose it`)
		else if (definition !== given)
			problems.push(
				`the model's command "${given.name}" is a different definition from the one exposed (made twice); expose the one listed in Model.make's commands`
			)
		return definition === undefined || definition !== given ? [] : [definition]
	})
	const queries = queriesGiven.flatMap((given) => {
		const query = model.queries.find((candidate) => candidate.name === given.name)
		if (query === undefined)
			problems.push(`the model has no query "${given.name}"; list it in Model.make's queries to expose it`)
		else if (query !== given)
			problems.push(
				`the model's query "${given.name}" is a different definition from the one exposed (made twice); expose the one listed in Model.make's queries`
			)
		return query === undefined || query !== given ? [] : [query]
	})
	if (problems.length > 0) throw new ApiInvalid({ model: model.name, problems })

	const group = RpcGroup.make(
		...commands.map(commandRpc),
		...queries.map(queryRpc),
		...queries.map(queryWatchRpc)
	)
	const procedures: Record<string, Handler> = Object.fromEntries([
		...commands.map((definition) => [definition.name, commandHandler(definition, debug)]),
		...queries.map((query) => [query.name, queryHandler(query, debug)]),
	])
	const watchers: Record<string, StreamHandler> = Object.fromEntries(
		queries.map((query) => [watchName(query.name), watchHandler(query, debug)])
	)
	const planners: Record<string, Handler> = Object.fromEntries(
		commands.map((definition) => [definition.name, planHandler(definition, debug)])
	)
	const planRunners: Record<string, Handler> = Object.fromEntries(
		commands.map((definition) => [definition.name, planRunHandler(definition, debug)])
	)

	return {
		_tag: "Api",
		model,
		debug,
		exposed: { commands: commandNames as never, queries: queryNames as never },
		group: group as never,
		[internal]: makeInternal(group, { procedures, planners, planRunners, watchers }) as never,
	}
}

/** `api` with its handlers replaced by `of`'s: every other field kept. */
const withInternal = <A extends Any>(api: A, of: (handlers: Internal) => Omit<Internal, "handlers">): A =>
	({ ...api, [internal]: makeInternal(api.group, of(internalOf(api))) }) as A

/** Each of `handlers`, by name, through `f`. */
const mapHandlers = <H>(handlers: { readonly [name: string]: H }, f: (handler: H, name: string) => H) =>
	Object.fromEntries(Object.entries(handlers).map(([name, handler]) => [name, f(handler, name)]))

/**
 * The `Api` with request-context middleware: `context` builds, per request,
 * services the exposed commands' `handle` reads (the `Actor`, say),
 * and each handler runs with them. Its handlers no longer need what `context`
 * provides, and need what `context` itself needs. Applied again, the later
 * middleware runs first and the earlier one's services win on a clash.
 *
 * **Example** (The actor from a request header)
 *
 * ```ts
 * import { Context, Effect } from "effect"
 * import { Actor } from "causalog"
 * import { Api } from "@causalog/api"
 * import { Library, commands, queries } from "./library.js"
 *
 * const LibraryApi = Api.make(Library, { expose: { commands, queries } })
 *
 * // Trusted: whoever the `x-member` header names runs the command, unchecked.
 * // For a local test only; `Api.withAuthentication` checks a credential instead.
 * export const served = Api.withRequestContext(LibraryApi, ({ headers }) =>
 *   Effect.succeed(Context.make(Actor.Host.Any, Actor.test({ app: { name: headers["x-member"] ?? "nobody" } })))
 * )
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const withRequestContext = <A extends Any, P, R = never>(
	api: A,
	context: RequestContext<P, R>
): WithRequestContext<A, P, R> => {
	const middleware = context as RequestContext<unknown, unknown>
	const provide = (handler: Handler) => provideRequestContext(handler, middleware, api.debug)
	return withInternal(api, (handlers) => ({
		procedures: mapHandlers(handlers.procedures, provide),
		planners: mapHandlers(handlers.planners, provide),
		planRunners: mapHandlers(handlers.planRunners, provide),
		watchers: mapHandlers(handlers.watchers, (handler: StreamHandler) =>
			provideRequestContextStream(handler, middleware, api.debug)
		),
	})) as never
}

/**
 * `A` with middleware providing `P` and needing `R`: its handlers need
 * neither what `A`'s middleware nor what this one provides.
 *
 * @since 0.1.0
 * @public
 */
export type WithRequestContext<A extends Any, P, R> =
	A extends Api<infer M, infer CN, infer QN, infer P0, infer R0> ? Api<M, CN, QN, P0 | P, Exclude<R0, P> | R> : never

/**
 * The `Api` with the `Authentication` port as its request context: each
 * request's credential (its headers; a bearer token unless `credential` says
 * otherwise) is authenticated by `provider`, a value that travels with the
 * Api (without it, by the provider the host provides,
 * `Authentication.layer(provider)`), and the exposed commands run as the
 * `Actor` built from it (`actor`, given the provider's claims, typed;
 * `Authentication.toActor` unless given). A missing or refused credential is
 * `Unauthenticated` (HTTP 401) unless `anonymous` lets a request without one
 * run as `Actor.anonymous`; a provider that could not be reached is
 * `AuthenticationUnavailable` (HTTP 503).
 *
 * **Example** (Bearer tokens checked by a provider)
 *
 * ```ts
 * import { Authentication } from "causalog"
 * import { Memory } from "causalog/memory"
 * import { Api } from "@causalog/api"
 * import { Library, commands, library, queries } from "./library.js"
 *
 * const LibraryApi = Api.make(Library, { expose: { commands, queries } })
 *
 * // A test provider, a table of tokens: for a local test only. In production, `Oidc.provider`
 * // of `@causalog/auth-oidc` verifies the issuer's tokens.
 * const provider = Authentication.test({ "token-mary": { subject: "Mary" } })
 *
 * // `Authorization: Bearer token-mary` runs as Mary; any other token, or none, answers 401.
 * export const handler = Api.toWebHandler(Api.withAuthentication(LibraryApi, { provider }), Memory.layer(library))
 * ```
 *
 * @since 0.1.0
 * @public
 */
export function withAuthentication<A extends Any, Claims, R, App = undefined>(
	api: A,
	options: AuthenticatedOptions<App, Claims, R> & { readonly provider: Authentication.Provider<Claims, R> }
): WithRequestContext<A, Actor.Actor, R>
export function withAuthentication<A extends Any, App = undefined>(
	api: A,
	options?: AuthenticatedOptions<App>
): WithRequestContext<A, Actor.Actor, Authentication.Service>
export function withAuthentication<A extends Any>(
	api: A,
	options?: AuthenticatedOptions<unknown, unknown, unknown>
): WithRequestContext<A, Actor.Actor, unknown> {
	return withRequestContext(api, authenticated(options as AuthenticatedOptions<unknown>))
}

/**
 * What a command's success holds that every command's has: its commit token.
 *
 * @since 0.1.0
 * @public
 */
export interface CommandSucceeded {
	/** The commit token: the store position the command's append left the store at. */
	readonly position: Position
}

/**
 * Options of {@link tap}: the hooks a host runs beside the `Api`'s handlers.
 *
 * @since 0.1.0
 * @public
 */
export interface TapOptions {
	/**
	 * Runs after each command's success, with the command's name and its
	 * success, before the answer leaves: on RPC, HTTP and MCP (a confirmed
	 * proposal included, a proposal made runs nothing) and in process. A
	 * refused or failed command, and a query's answer, run nothing. A hook
	 * that fails or dies is logged with the command's name, and the command
	 * still answers its success: its events are appended.
	 */
	readonly command?: (name: string, success: CommandSucceeded) => Effect.Effect<unknown>
}

/**
 * `api` with a host's hooks on its handlers: `command` runs after each
 * exposed command's success, on every surface `api` is served on. The result
 * is an `Api` of the same type. A tap is an observer: it never changes an
 * answer, so a hook that fails or dies is logged (with the command's name)
 * and the command still answers the success it committed. A tap of a tapped
 * `Api` runs both hooks, the earlier first; a request context applied before
 * or after the tap still runs the command.
 *
 * **Example** (Logging each command's commit token)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Api } from "@causalog/api"
 * import { Library, commands, queries } from "./library.js"
 *
 * const LibraryApi = Api.make(Library, { expose: { commands, queries } })
 *
 * // Logs "BookAdded at …" after each success, on HTTP, RPC, MCP and in process alike.
 * export const audited = Api.tap(LibraryApi, {
 *   command: (name, success) => Effect.log(`${name} at ${success.position}`),
 * })
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const tap = <A extends Any>(api: A, options: TapOptions): A => {
	const command = options.command
	if (command === undefined) return api
	const commands = new Set(api.exposed.commands)
	const after = (handler: Handler, name: string): Handler =>
		commands.has(name)
			? (payload, request) =>
					Effect.tap(handler(payload, request), (success) =>
						Effect.catchCause(Effect.suspend(() => command(name, success as CommandSucceeded)), (cause) =>
							Effect.logError(`Api.tap: the command hook of ${name} failed; its answer stands`, cause)
						)
					)
			: handler
	return withInternal(api, (handlers) => ({
		procedures: mapHandlers(handlers.procedures, after),
		planners: handlers.planners,
		planRunners: mapHandlers(handlers.planRunners, after),
		watchers: handlers.watchers,
	}))
}

/**
 * The handlers of `api`'s RPC group (`api.group`) as a layer, run against the
 * store, with `api`'s request context built per request: what a host serving
 * the group itself provides (`RpcServer`, `RpcTest.makeClient`).
 *
 * **Example** (Calling the RPC group with Effect's test client)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { RpcTest } from "effect/rpc"
 * import { Memory } from "causalog/memory"
 * import { Api } from "@causalog/api"
 * import { Library, commands, library, queries } from "./library.js"
 *
 * const LibraryApi = Api.make(Library, { expose: { commands, queries } })
 *
 * export const program = Effect.gen(function* () {
 *   const client = yield* RpcTest.makeClient(LibraryApi.group)
 *   const added = yield* client.BookAdded({ title: "Seeing Like a State", isbn: "978-0300078152" })
 *   return added.all.length // 1: the one BookAdded it appended
 * }).pipe(Effect.scoped, Effect.provide(Api.layerHandlers(LibraryApi)), Effect.provide(Memory.layer(library)))
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const layerHandlers = <A extends Any>(
	api: A
): Layer.Layer<Rpc.ToHandler<RpcsOf<A>>, never, Services<A>> => internalOf(api).handlers as never

/**
 * Where `layerRpc` serves the RPC group unless told otherwise.
 *
 * @since 0.1.0
 * @public
 */
export const rpcPath = "/rpc" as const

/**
 * Options of `layerRpc`.
 *
 * @since 0.1.0
 * @public
 */
export interface RpcOptions {
	/** Where the RPC group is mounted on the host's router; `/rpc` (`rpcPath`) unless given. */
	readonly path?: HttpRouter.PathInput
}

/**
 * The `Api`'s RPC group on a host's `HttpRouter` at `path` (default `/rpc`),
 * over HTTP with NDJSON serialization (framed, so a watch streams), its
 * handlers included: what `clientHttp` calls. A host mounts it beside its
 * other routes.
 *
 * **Example** (The RPC group under a path of the host's)
 *
 * ```ts
 * import { Layer } from "effect"
 * import { Memory } from "causalog/memory"
 * import { Api } from "@causalog/api"
 * import { Library, commands, library, queries } from "./library.js"
 *
 * const LibraryApi = Api.make(Library, { expose: { commands, queries } })
 *
 * // What `Api.clientHttp(LibraryApi, { baseUrl, path: "/library/rpc" })` calls. The host
 * // serves the router (`HttpRouter.serve` on its `HttpServer`).
 * export const Rpc = Api.layerRpc(LibraryApi, { path: "/library/rpc" }).pipe(Layer.provide(Memory.layer(library)))
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const layerRpc = <A extends Any>(
	api: A,
	options?: RpcOptions
): Layer.Layer<never, never, HttpRouter.HttpRouter | Services<A>> =>
	RpcServer.layerHttp({
		group: api.group as unknown as RpcGroup.RpcGroup<Rpc.Any>,
		path: options?.path ?? rpcPath,
		protocol: "http",
	}).pipe(
		Layer.provide([internalOf(api).handlers as unknown as Layer.Layer<never>, RpcSerialization.layerNdjson])
	) as never

/**
 * Which surfaces `layer` and `toWebHandler` serve, each with its own options:
 * all three unless one is `false`.
 *
 * @since 0.1.0
 * @public
 */
export interface LayerOptions {
	/** The HTTP endpoints and `/openapi.json` (`layerHttp`). */
	readonly http?: false | HttpOptions
	/** The RPC group at `/rpc` (`layerRpc`). */
	readonly rpc?: false | RpcOptions
	/** The tools at `/mcp` (`layerMcp`). */
	readonly mcp?: false | McpOptions
}

/**
 * `Proposals` when `O`'s tools ask for confirmation; nothing otherwise.
 *
 * @since 0.1.0
 * @public
 */
export type LayerProposals<O extends LayerOptions> = O extends { readonly mcp: { readonly tools: infer T } }
	? T extends ToolkitOptions
		? ProposalsOf<T>
		: never
	: never

/**
 * The `Api`'s three surfaces on a host's `HttpRouter`, over the same services:
 * `layerHttp`, `layerRpc` and `layerMcp`, each given its own options. A
 * surface set to `false` is left out, and its paths answer 404.
 *
 * **Example** (HTTP and RPC on a host's router, without MCP)
 *
 * ```ts
 * import { Layer } from "effect"
 * import { HttpRouter } from "effect/http"
 * import { Memory } from "causalog/memory"
 * import { Api } from "@causalog/api"
 * import { Library, commands, library, queries } from "./library.js"
 *
 * const LibraryApi = Api.make(Library, { expose: { commands, queries } })
 *
 * // `/commands/*`, `/queries/*`, `/openapi.json` and `/rpc`; `/mcp` answers 404.
 * export const App = HttpRouter.serve(Api.layer(LibraryApi, { mcp: false })).pipe(Layer.provide(Memory.layer(library)))
 * // The host provides an `HttpServer` (`NodeHttpServer.layer`, say) and launches `App`.
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const layer = <A extends Any, const O extends LayerOptions = {}>(
	api: A,
	options?: O
): Layer.Layer<never, Cause.IllegalArgumentError, HttpRouter.HttpRouter | Services<A> | LayerProposals<O>> => {
	const surfaces: Array<Layer.Layer<never, unknown, unknown>> = []
	if (options?.http !== false) surfaces.push(layerHttp(api, options?.http))
	if (options?.rpc !== false) surfaces.push(layerRpc(api, options?.rpc))
	if (options?.mcp !== false) surfaces.push(layerMcp(api, options?.mcp))
	return Layer.mergeAll(Layer.empty, ...surfaces) as never
}

/**
 * The exposed commands of `A` whose handlers read the actor, when its request
 * context does not provide it; `never` when none does or it does.
 */
type ActorReaders<A extends Any> = 0 extends 1 & Services<A>
	? never // `Api.Any`: its services are not known
	: Actor.Actor extends Services<A>
	? {
			readonly [N in A["exposed"]["commands"][number]]: N extends CommandName<A["model"]["commands"]>
				? Actor.Actor extends CommandServices<A["model"]["commands"], N>
					? N
					: never
				: never
		}[A["exposed"]["commands"][number]]
	: never

/**
 * What `toWebHandler` takes as `services` for `A`: the layer `L` when it
 * provides what `A` needs. When an exposed command reads the actor and neither
 * `A`'s request context nor `L` provides it, a type whose one property names
 * the commands and the two ways to provide one, so the error says so.
 */
type ServicesFor<A extends Any, L, O extends LayerOptions> = [ActorReaders<A>] extends [never]
	? ProvidesServices<A, L, O>
	: L extends Layer.Layer<infer ROut, any, any>
		? [Actor.Actor] extends [ROut]
			? ProvidesServices<A, L, O>
			: {
					readonly "commands reading an actor nothing provides (use Api.withAuthentication, Api.withRequestContext or Actor.layer)": ActorReaders<A>
				}
		: ProvidesServices<A, L, O>

/** `L` when it provides `A`'s services; otherwise the layer it should be. */
type ProvidesServices<A extends Any, L, O extends LayerOptions> =
	L extends Layer.Layer<Services<A> | LayerProposals<O>, any> ? L : Layer.Layer<Services<A> | LayerProposals<O>, LayerError<L>>

type LayerError<L> = L extends Layer.Layer<any, infer E, any> ? E : never

/**
 * One web `fetch` serving the `Api` (`layer`: HTTP, RPC and MCP unless
 * `options` leaves one out), its services from `services`. `dispose` releases
 * them. When an exposed command reads the actor and nothing provides it (no
 * `Api.withAuthentication` or `Api.withRequestContext`, no `Actor.layer` in
 * `services`), it does not compile, and the error names the commands.
 *
 * **Example** (A command, then a query, over one fetch)
 *
 * ```ts
 * import { Memory } from "causalog/memory"
 * import { Api } from "@causalog/api"
 * import { Library, commands, library, queries } from "./library.js"
 *
 * export const handler = Api.toWebHandler(Api.make(Library, { expose: { commands, queries } }), Memory.layer(library))
 *
 * const post = (path: string, body: unknown) =>
 *   handler.fetch(new Request(`http://library.test${path}`, { method: "POST", body: JSON.stringify(body) }))
 *
 * // One store behind both calls: the query reads the book the command added.
 * export const everLoaned = async () => {
 *   const added = await (await post("/commands/BookAdded", { title: "Seeing Like a State", isbn: "978-0300078152" })).json()
 *   const answer = await (await post("/queries/EverLoaned", { book: added.ids.bookAdded })).json()
 *   return answer.value // false: added, never lent
 * }
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const toWebHandler = <A extends Any, L extends Layer.Layer<never, unknown, never>, const O extends LayerOptions = {}>(
	api: A,
	services: ServicesFor<A, L, O>,
	options?: O
): {
	readonly fetch: (request: Request) => Promise<Response>
	readonly ready: () => Promise<void>
	readonly dispose: () => Promise<void>
} => {
	const web = HttpRouter.toWebHandler(
		(layer(api, options) as Layer.Layer<never, never, HttpRouter.HttpRouter>).pipe(
			Layer.provide(services as unknown as Layer.Layer<never>)
		),
		{ disableLogger: true }
	)
	return { fetch: (request) => web.handler(request), ready: web.ready, dispose: web.dispose }
}

/**
 * The procedures of an `Api`, as a union of `Rpc`s (for `RpcClient.RpcClient<RpcsOf<typeof api>>`).
 *
 * @since 0.1.0
 * @public
 */
export type RpcsOf<A extends Any> = A["group"] extends RpcGroup.RpcGroup<infer R> ? R : never

export { clientHttp, clientInProcess, type Client, type ClientHttpOptions, type InProcessClient } from "./Client.js"
export {
	confirm,
	layerMcp,
	layerToolkit,
	mcpPath,
	OperationUnknown,
	PROPOSAL_TTL_MILLIS,
	ProposalNotFound,
	Proposals,
	toToolkit,
	type CatalogueTools,
	type ConfirmFailure,
	type McpOptions,
	type Proposal,
	type ProposalsOf,
	type ToolkitOptions,
	type ToolName,
	type Tools,
	type ToolsOf,
} from "./Ai.js"
export { layerHttp, openApi, openApiPath, toHttpApi, type HttpOptions } from "./Http.js"
export { authenticated } from "./Middleware.js"
export type { AuthenticatedOptions, Request, RequestContext, StreamHandler } from "./Middleware.js"
export type { FailureOf, InputOf, RequestError, SuccessOf } from "./Rpc.js"
