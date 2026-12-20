/**
 * `Api` (U01, R2C-17): the commands and queries of a model a client may
 * reach, and the RPC group that serves them. Nothing is exposed by default
 * (DR-10): a command or query is reachable only when `expose` lists it, by
 * value: the definitions themselves, as the model lists them.
 *
 *     const Library = Model.make("Library", { events, commands: [LoanBook, ReturnBook], queries: [OpenLoans] })
 *     const LibraryApi = Api.make(Library, {
 *       expose: { commands: [LoanBook], queries: [OpenLoans] },
 *     })
 *
 *     LibraryApi.group      // an RpcGroup: one procedure per exposed command and query,
 *                           // and a `<name>.watch` stream per exposed query (U03)
 *     LibraryApi.handlers   // the layer that runs them against the store
 *     Api.layerHttp(LibraryApi)                 // the group on a host's HttpRouter
 *     Api.toWebHandler(LibraryApi, storeLayer)  // one `fetch` serving it
 *     Api.withRequestContext(LibraryApi, ctx)   // the services handlers read, built per request
 *     Api.withAuthentication(LibraryApi)        // the `Actor` from the `Authentication` port
 *     Api.clientHttp(LibraryApi, { baseUrl })   // a typed client over HTTP
 *     Api.clientInProcess(LibraryApi)           // the same client, calling the handlers
 *
 * The model is a `Model` (`Model.make`, MD01). `access` (authorization)
 * comes later.
 *
 * @module
 */
import { Layer } from "effect"
import { HttpRouter } from "effect/http"
import { RpcGroup, RpcSerialization, RpcServer } from "effect/rpc"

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

import type {
	AuthenticatedOptions,
	Handler,
	Request as RequestInfo,
	RequestContext,
	StreamHandler,
} from "./Middleware.js"
import type { CommandRpc, CommandServices, QueryRpc, QueryWatchRpc } from "./Rpc.js"
import type { Rpc } from "effect/rpc"
import type { AnyQuery } from "./Rpc.js"
import type { Actor, Authentication, CommandName, EventStore, Model } from "causalog"
import type { EventStoreReader } from "causalog/store"

/** What an `Api` is made from: any `Model`. */
export type AnyModel = Model.Model

/** The names of the queries `Qs` (a model's `queries`). */
export type QueryName<Qs extends ReadonlyArray<AnyQuery>> = Qs[number]["name"]

/** Query `N` of the queries `Qs`. */
export type QueryOf<Qs extends ReadonlyArray<AnyQuery>, N extends QueryName<Qs>> = Extract<
	Qs[number],
	{ readonly name: N }
>

/**
 * The commands and queries to expose, by value (the definitions the model
 * lists); each list defaults to none.
 */
export interface Expose<Cs extends ReadonlyArray<{ readonly name: string }>, Qs extends ReadonlyArray<AnyQuery>> {
	readonly commands?: Cs
	readonly queries?: Qs
}

/**
 * The procedures of an `Api` exposing commands `CN` of `CR` and queries `QN`
 * of `Qs`: one per command and query, and a watch per query.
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

/** The services the handlers of an `Api` need: the store and the exposed commands' own. */
export type Services<CR, CN extends CommandName<CR>> =
	| EventStore
	| EventStoreReader
	| { readonly [N in CN]: CommandServices<CR, N> }[CN]

/**
 * An `Api` of model `M` exposing commands `CN` and queries `QN`, whose
 * request-context middleware provides services `P` and needs services `PR`.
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
	/** The exposed names, in the order given. */
	readonly exposed: { readonly commands: ReadonlyArray<CN>; readonly queries: ReadonlyArray<QN> }
	/** One procedure per exposed command and query, named as it is. */
	readonly group: RpcGroup.RpcGroup<Rpcs<M["commands"], M["queries"], CN, QN>>
	/**
	 * The handlers of `group`, run against the store, with the services the
	 * request-context middleware provides built per request.
	 */
	readonly handlers: Layer.Layer<
		Rpc.ToHandler<Rpcs<M["commands"], M["queries"], CN, QN>>,
		never,
		Exclude<Services<M["commands"], CN>, P> | PR
	>
	/** Each procedure's handler by name: what `handlers` serves and `clientInProcess` calls. */
	readonly procedures: { readonly [name: string]: Handler }
	/**
	 * Each exposed command's planner, by its name: `CommandDefinition.plan`
	 * with the same request-context middleware as its procedure. Not served
	 * over RPC or HTTP; `Ai`'s approval flow calls it.
	 */
	readonly planners: { readonly [name: string]: Handler }
	/**
	 * Each exposed command's plan runner, by its name: `CommandDefinition.runPlan`
	 * (payload `{ input, plan }`) with the same request-context middleware as
	 * its procedure. Not served over RPC or HTTP; `Ai.confirm` calls it.
	 */
	readonly planRunners: { readonly [name: string]: Handler }
	/** Each exposed query's watch handler, by its procedure's name (`<name>.watch`). */
	readonly watchers: { readonly [name: string]: StreamHandler }
}

/** Any `Api`. */
export interface Any {
	readonly _tag: "Api"
	readonly model: AnyModel
	readonly exposed: { readonly commands: ReadonlyArray<string>; readonly queries: ReadonlyArray<string> }
	readonly group: RpcGroup.RpcGroup<any>
	readonly handlers: Layer.Layer<any, never, any>
	readonly procedures: { readonly [name: string]: Handler }
	readonly planners: { readonly [name: string]: Handler }
	readonly planRunners: { readonly [name: string]: Handler }
	readonly watchers: { readonly [name: string]: StreamHandler }
}

/**
 * The services an `Api`'s handlers need: the store, and the services the exposed
 * commands' handlers read that its middleware does not provide, with the middleware's own.
 */
export type Requirements<A extends Any> =
	A["handlers"] extends Layer.Layer<any, any, infer R> ? R : never

/**
 * An `Api` exposing the given commands and queries of `model`, and only
 * those, by value: `expose: { commands: [LoanBook], queries: [OpenLoans] }`.
 * A definition the model does not hold (by name and identity), one given
 * twice, or a command and a query of the same name (counting each query's
 * `<name>.watch`) is a construction error.
 */
export const make = <
	M extends AnyModel,
	const Cs extends ReadonlyArray<M["commands"][CommandName<M["commands"]>]> = readonly [],
	const Qs extends ReadonlyArray<M["queries"][number]> = readonly [],
>(
	model: M,
	options: { readonly expose: Expose<Cs, Qs> }
): Api<M, Cs[number]["name"] & CommandName<M["commands"]>, Qs[number]["name"] & QueryName<M["queries"]>> => {
	const commandsGiven: ReadonlyArray<{ readonly name: string }> = options.expose.commands ?? []
	const queriesGiven: ReadonlyArray<AnyQuery> = options.expose.queries ?? []
	const commandNames = commandsGiven.map((definition) => definition.name)
	const queryNames = queriesGiven.map((query) => query.name)
	const seen = new Set<string>()
	for (const name of [...commandNames, ...queryNames, ...queryNames.map(watchName)]) {
		if (seen.has(name)) throw new Error(`Api: "${name}" is exposed twice.`)
		seen.add(name)
	}
	const commands = commandsGiven.map((given) => {
		const definition = Object.hasOwn(model.commands, given.name) ? model.commands[given.name] : undefined
		if (definition === undefined || definition !== given)
			throw new Error(`Api: the model has no command "${given.name}".`)
		return definition
	})
	const queries = queriesGiven.map((given) => {
		const query = model.queries.find((candidate) => candidate.name === given.name)
		if (query === undefined || query !== given) throw new Error(`Api: the model has no query "${given.name}".`)
		return query
	})

	const group = RpcGroup.make(
		...commands.map(commandRpc),
		...queries.map(queryRpc),
		...queries.map(queryWatchRpc)
	)
	const procedures: Record<string, Handler> = Object.fromEntries([
		...commands.map((definition) => [definition.name, commandHandler(definition)]),
		...queries.map((query) => [query.name, queryHandler(query)]),
	])
	const watchers: Record<string, StreamHandler> = Object.fromEntries(
		queries.map((query) => [watchName(query.name), watchHandler(query)])
	)
	const planners: Record<string, Handler> = Object.fromEntries(
		commands.map((definition) => [definition.name, planHandler(definition)])
	)
	const planRunners: Record<string, Handler> = Object.fromEntries(
		commands.map((definition) => [definition.name, planRunHandler(definition)])
	)

	return {
		_tag: "Api",
		model,
		exposed: { commands: commandNames as never, queries: queryNames as never },
		group: group as never,
		handlers: handlersOf(group, procedures, watchers) as never,
		procedures,
		planners,
		planRunners,
		watchers,
	}
}

/** The layer serving `procedures` and `watchers` as the handlers of `group`. */
const handlersOf = (
	group: RpcGroup.RpcGroup<any>,
	procedures: Record<string, Handler>,
	watchers: Record<string, StreamHandler>
) =>
	group.toLayer(
		Object.fromEntries(
			Object.entries({ ...procedures, ...watchers }).map(([name, handler]) => [
				name,
				(payload: unknown, options: { readonly headers: RequestInfo["headers"] }) =>
					handler(payload, { procedure: name, headers: options.headers, payload }),
			])
		) as never
	)

/**
 * The `Api` with request-context middleware: `context` builds, per request,
 * services the exposed commands' `handle` reads (the `Actor`, say),
 * and each handler runs with them. Its handlers no longer need what `context`
 * provides, and need what `context` itself needs. Applied again, the later
 * middleware runs first and the earlier one's services win on a clash.
 */
export const withRequestContext = <A extends Any, P, R = never>(
	api: A,
	context: RequestContext<P, R>
): WithRequestContext<A, P, R> => {
	const procedures: Record<string, Handler> = Object.fromEntries(
		Object.entries(api.procedures).map(([name, handler]) => [
			name,
			provideRequestContext(handler, context as RequestContext<unknown, unknown>),
		])
	)
	const planners: Record<string, Handler> = Object.fromEntries(
		Object.entries(api.planners).map(([name, handler]) => [
			name,
			provideRequestContext(handler, context as RequestContext<unknown, unknown>),
		])
	)
	const planRunners: Record<string, Handler> = Object.fromEntries(
		Object.entries(api.planRunners).map(([name, handler]) => [
			name,
			provideRequestContext(handler, context as RequestContext<unknown, unknown>),
		])
	)
	const watchers: Record<string, StreamHandler> = Object.fromEntries(
		Object.entries(api.watchers).map(([name, handler]) => [
			name,
			provideRequestContextStream(handler, context as RequestContext<unknown, unknown>),
		])
	)
	return {
		...api,
		handlers: handlersOf(api.group as never, procedures, watchers) as never,
		procedures,
		planners,
		planRunners,
		watchers,
	} as never
}

/**
 * `A` with middleware providing `P` and needing `R`: its handlers need
 * neither what `A`'s middleware nor what this one provides.
 */
export type WithRequestContext<A extends Any, P, R> =
	A extends Api<infer M, infer CN, infer QN, infer P0, infer R0> ? Api<M, CN, QN, P0 | P, Exclude<R0, P> | R> : never

/**
 * The `Api` with the `Authentication` port as its request context (I03): each
 * request's credential (its headers; a bearer token unless `credential` says
 * otherwise) is authenticated by the provider the host provides
 * (`Authentication.layer(provider)`), and the exposed commands run as the
 * `Actor` built from it (`actor`; `Authentication.toActor` unless given).
 * A missing or refused credential is `Unauthenticated` (HTTP 401) unless
 * `anonymous` lets a request without one run as `Actor.anonymous`; a provider
 * that could not be reached is `AuthenticationUnavailable` (HTTP 503).
 *
 *     const served = Api.withAuthentication(LibraryApi)
 *     Api.toWebHandler(served, Layer.mergeAll(storeLayer, Authentication.layer(provider)))
 */
export const withAuthentication = <A extends Any, App = undefined>(
	api: A,
	options?: AuthenticatedOptions<App>
): WithRequestContext<A, Actor.Identifier, Authentication.Service> => withRequestContext(api, authenticated(options))

/** Where `layerHttp` serves the RPC group unless told otherwise. */
export const defaultPath = "/rpc" as const

/**
 * The `Api`'s RPC group on a host's `HttpRouter` at `path` (default `/rpc`),
 * over HTTP with NDJSON serialization (framed, so a watch streams), its
 * handlers included: a host mounts it
 * beside its other routes.
 */
export const layerHttp = <A extends Any>(
	api: A,
	options?: { readonly path?: HttpRouter.PathInput }
): Layer.Layer<never, never, HttpRouter.HttpRouter | Requirements<A>> =>
	RpcServer.layerHttp({
		group: api.group as unknown as RpcGroup.RpcGroup<Rpc.Any>,
		path: options?.path ?? defaultPath,
		protocol: "http",
	}).pipe(Layer.provide([api.handlers as unknown as Layer.Layer<never>, RpcSerialization.layerNdjson])) as never

/**
 * One web `fetch` serving the `Api` (`layerHttp` at `path`), its services
 * from `layer`. `dispose` releases them.
 */
export const toWebHandler = <A extends Any, E>(
	api: A,
	layer: Layer.Layer<Requirements<A>, E>,
	options?: { readonly path?: HttpRouter.PathInput }
): {
	readonly fetch: (request: Request) => Promise<Response>
	readonly ready: () => Promise<void>
	readonly dispose: () => Promise<void>
} => {
	const web = HttpRouter.toWebHandler(
		(layerHttp(api, options) as Layer.Layer<never, never, HttpRouter.HttpRouter>).pipe(
			Layer.provide(layer as unknown as Layer.Layer<never>)
		),
		{ disableLogger: true }
	)
	return { fetch: (request) => web.handler(request), ready: web.ready, dispose: web.dispose }
}

/** The procedures of an `Api`, as a union of `Rpc`s (for `RpcClient.RpcClient<RpcsOf<typeof api>>`). */
export type RpcsOf<A extends Any> = A["group"] extends RpcGroup.RpcGroup<infer R> ? R : never

export { clientHttp, clientInProcess, type ClientHttpOptions, type InProcessClient } from "./Client.js"
export { authenticated } from "./Middleware.js"
export type { AuthenticatedOptions, Request, RequestContext, StreamHandler } from "./Middleware.js"
export type { RequestError } from "./Rpc.js"
