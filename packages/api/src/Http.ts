/**
 * The `Api` as plain HTTP with an OpenAPI document: one
 * endpoint per exposed command and query on Effect's `HttpApi`, and
 * `/openapi.json` generated from it, for scripts and tools that speak HTTP
 * rather than Effect RPC.
 *
 *     const LibraryHttp = Api.toHttpApi(LibraryApi)   // the `HttpApi`
 *     const document = Api.openApi(LibraryApi)         // the OpenAPI document, as a value
 *     Api.layerHttp(LibraryApi)                        // its routes on a host's HttpRouter
 *
 * Endpoints (all `POST`, JSON in and out):
 *
 * - `/commands/{name}`: the command's encoded input as the body; answers
 *   `{ ids, all, appended, position, reply }` (`ids` by the name given in the
 *   chain, `all` in chain order, `appended` those this call stored).
 * - `/queries/{name}`: the query's encoded parameters as the body; answers
 *   `{ value, position }`: the answer and the store position it read up to.
 * - `GET /queries/{name}/watch?params=<JSON>&after=<position>&from=<position>`
 *   Server-Sent Events (`text/event-stream`), one `message` event per
 *   answer as it changes (`Queries.watch`), its data `{ value, position }` as
 *   JSON and its `id:` the position. `params` is the query's encoded
 *   parameters as JSON (absent: `{}`); `after` is a commit token's position
 *   (read-your-writes); `from`, or the `Last-Event-ID` header a reconnecting
 *   `EventSource` sends, resumes after the answer the client holds. A failure
 *   once the stream has started is the stream's last event
 *   (`effect/http-api/stream/failure`, its data the tagged error).
 * - `GET /openapi.json`: the document (`openApi`).
 *
 * A failure answers with the error catalogue's status (DR-10) and the
 * error as tagged JSON (`{ "_tag": "BookOnLoan", ... }`): a refusal, tagged by
 * the name its requirement gave `refuse`, 409 (as `AppendConflicted`, a
 * conflict that outlived the command's retries), an input or body that does not decode `InputInvalid` 400, a query
 * refused beyond its bound `QueryBoundExceeded` 422, a storage failure 503.
 * A defect answers 500 with no detail; its cause is logged on the server. An
 * `Api` made with `debug: true` answers it 500 with its text instead
 * (`{ "_tag": "Defect", "message": … }`), for development.
 *
 * A query's or a command's `description` (`Query.make(name, { description, … })`,
 * `Command.make(name, { description, … })`, which sets it as the input
 * schema's `description` annotation) is its operation's description in the
 * document; a query's is followed by its sources and fold printed as
 * Cypher/GQL (`Query.toCypher`).
 *
 * The request-context middleware of the `Api` (`Api.withRequestContext`,
 * `Api.withAuthentication`) runs for every endpoint, with the request's HTTP
 * headers. Its refusals answer as the others do: `Unauthenticated` 401,
 * `AuthenticationUnavailable` 503. On a watch it runs when the stream
 * starts, so a refusal there is the stream's last event.
 *
 * @module
 */
import { Effect, Layer, Schema as S, SchemaAST, Stream } from "effect"
import { HttpServer, HttpServerResponse } from "effect/http"
import { HttpApi, HttpApiBuilder, HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/http-api"
import {
	AppendConflicted,
	AuthenticationUnavailable,
	ChainRefUnresolved,
	DraftPayloadInvalid,
	InputInvalid,
	StorageUnreachable,
	StorageBusy,
	QueryBoundExceeded,
	Unauthenticated,
} from "causalog"
import { PayloadNotCanonical, PositionAhead, PositionFromAnotherInstance } from "causalog/store"

import {
	commandSuccess,
	httpStatusOf,
	queryDescription,
	querySuccess,
	refusalsOf,
	watchName,
} from "./Rpc.js"

import { internalOf } from "./Internal.js"
import type { Any, Services } from "./Api.js"
import type { Request as RequestInfo } from "./Middleware.js"
import type { AnyQuery } from "./Rpc.js"
import type { HttpRouter, HttpServerRequest } from "effect/http"
import type { AnyCommandDefinition } from "causalog"

/**
 * Options of the `HttpApi` and its OpenAPI document (`toHttpApi`, `openApi`, `layerHttp`).
 *
 * @since 0.1.0
 * @public
 */
export interface HttpOptions {
	/** The document's title; the model's name unless given. */
	readonly title?: string
	/** The document's version (of the `Api`, not of the library); `0.1.0` unless given. */
	readonly version?: string
	/** The document's description. */
	readonly description?: string
}

/**
 * Where `layerHttp` serves the OpenAPI document.
 *
 * @since 0.1.0
 * @public
 */
export const openApiPath = "/openapi.json" as const

/** The groups of endpoints: commands and queries. */
export const commandsGroup = "commands" as const
export const queriesGroup = "queries" as const

/** An error schema with the HTTP status the catalogue gives its tag. */
const withCatalogueStatus = <Schema extends S.Top>(tag: string, schema: Schema) =>
	schema.pipe(HttpApiSchema.status(httpStatusOf({ _tag: tag })))

/** Every command's failures besides its refusals. */
const commandErrors = [
	withCatalogueStatus("InputInvalid", InputInvalid),
	withCatalogueStatus("AppendConflicted", AppendConflicted),
	withCatalogueStatus("DraftPayloadInvalid", DraftPayloadInvalid),
	withCatalogueStatus("ChainRefUnresolved", ChainRefUnresolved),
	withCatalogueStatus("PayloadNotCanonical", PayloadNotCanonical),
	withCatalogueStatus("StorageUnreachable", StorageUnreachable),
	withCatalogueStatus("StorageBusy", StorageBusy),
	withCatalogueStatus("Unauthenticated", Unauthenticated),
	withCatalogueStatus("AuthenticationUnavailable", AuthenticationUnavailable),
] as const

/** A watch's failures before its stream starts. */
const watchErrors = [
	withCatalogueStatus("InputInvalid", InputInvalid),
	withCatalogueStatus("StorageUnreachable", StorageUnreachable),
	withCatalogueStatus("StorageBusy", StorageBusy),
	withCatalogueStatus("Unauthenticated", Unauthenticated),
	withCatalogueStatus("AuthenticationUnavailable", AuthenticationUnavailable),
] as const

/** A query's failures: a watch's, and its bound (`run` refuses beyond it, #202; a watch does not). */
const queryErrors = [...watchErrors, withCatalogueStatus("QueryBoundExceeded", QueryBoundExceeded)] as const

/** A watch's failures, as the stream's last event. */
const watchStreamErrors = S.Union([
	StorageUnreachable,
	StorageBusy,
	PositionAhead,
	PositionFromAnotherInstance,
	Unauthenticated,
	AuthenticationUnavailable,
])

/**
 * One answer of a query's watch as a Server-Sent Event: `id:` its position,
 * data the answer as JSON, encoded with the query's answer schema (DR-77).
 */
export const answerEvent = (query?: AnyQuery) =>
	S.Struct({
		id: S.String,
		event: S.String,
		data: S.fromJsonString(S.toCodecJson(querySuccess(query))),
	})

/** The search parameters of a watch's URL, each a string. */
const watchUrlParams = S.Struct({
	params: S.optional(S.String),
	after: S.optional(S.String),
	from: S.optional(S.String),
})

/** The operation's description, if there is one. */
const describe = <E extends HttpApiEndpoint.Top>(endpoint: E, description: string | undefined): E =>
	description === undefined
		? endpoint
		: (endpoint.annotateMerge(OpenApi.annotations({ description })) as E)

const commandEndpoint = (definition: AnyCommandDefinition): HttpApiEndpoint.Top =>
	describe(
		HttpApiEndpoint.post(definition.name, `/commands/${definition.name}`, {
			payload: definition.inputSchema as S.Top as S.Codec<unknown>,
			success: commandSuccess(definition),
			// Its refusals first, each with the refusals' status (`CommandRefused`).
			error: [
				...refusalsOf(definition).map((refusal) => withCatalogueStatus("CommandRefused", refusal)),
				...commandErrors,
			] as never,
		}) as unknown as HttpApiEndpoint.Top,
		SchemaAST.resolveDescription(definition.inputSchema.ast)
	)

const queryEndpoint = (query: AnyQuery): HttpApiEndpoint.Top =>
	describe(
		HttpApiEndpoint.post(query.name, `/queries/${query.name}`, {
			payload: query.params as S.Codec<unknown>,
			success: querySuccess(query),
			error: queryErrors,
		}) as unknown as HttpApiEndpoint.Top,
		queryDescription(query)
	)

const watchEndpoint = (query: AnyQuery): HttpApiEndpoint.Top =>
	describe(
		HttpApiEndpoint.get(watchName(query.name), `/queries/${query.name}/watch`, {
			query: watchUrlParams,
			success: HttpApiSchema.StreamSse({ events: answerEvent(query), error: watchStreamErrors }),
			error: watchErrors,
		}) as unknown as HttpApiEndpoint.Top,
		`Watch ${query.name}: its answers as Server-Sent Events, one each time they change.` +
			(query.description === undefined ? "" : ` ${query.description}`)
	)

const definitionsOf = (api: Any) => ({
	commands: api.exposed.commands.map((name) => api.model.commands[name] as AnyCommandDefinition),
	queries: api.exposed.queries.map(
		(name) => api.model.queries.find((query) => query.name === name) as AnyQuery
	),
})

const cache = new WeakMap<Any, Map<string, HttpApi.Top>>()

/**
 * The `Api` as an Effect `HttpApi`: a `commands` group with one `POST
 * /commands/{name}` per exposed command and a `queries` group with one `POST
 * /queries/{name}` and one `GET /queries/{name}/watch` per exposed query (a
 * group with no endpoint is left out).
 * The same `Api` and options give the same value.
 *
 * **Example** (The Api's HttpApi and its groups)
 *
 * ```ts
 * import { Api } from "@causalog/api"
 * import { Library, commands, queries } from "./library.js"
 *
 * const LibraryApi = Api.make(Library, { expose: { commands, queries } })
 *
 * export const LibraryHttp = Api.toHttpApi(LibraryApi, { title: "Library" })
 *
 * // ["commands", "queries"]
 * export const groups = Object.keys(LibraryHttp.groups)
 *
 * // true: the same `Api` and options give the same value
 * export const same = Api.toHttpApi(LibraryApi, { title: "Library" }) === LibraryHttp
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const toHttpApi = (api: Any, options?: HttpOptions): HttpApi.Top => {
	const key = JSON.stringify(options ?? {})
	let byOptions = cache.get(api)
	if (byOptions === undefined) {
		byOptions = new Map()
		cache.set(api, byOptions)
	}
	const cached = byOptions.get(key)
	if (cached !== undefined) return cached

	const { commands, queries } = definitionsOf(api)
	let http: HttpApi.Top = HttpApi.make(api.model.name) as unknown as HttpApi.Top
	if (commands.length > 0) {
		const [first, ...rest] = commands.map(commandEndpoint)
		http = http.add(HttpApiGroup.make(commandsGroup).add(first!, ...rest) as never) as never
	}
	if (queries.length > 0) {
		const [first, ...rest] = queries.flatMap((query) => [queryEndpoint(query), watchEndpoint(query)])
		http = http.add(HttpApiGroup.make(queriesGroup).add(first!, ...rest) as never) as never
	}
	http = http.annotateMerge(
		OpenApi.annotations({
			title: options?.title ?? api.model.name,
			version: options?.version ?? "0.1.0",
			...(options?.description === undefined ? {} : { description: options.description }),
		})
	) as HttpApi.Top
	byOptions.set(key, http)
	return http
}

/**
 * The OpenAPI 3.1 document of the `Api` (what `layerHttp` serves at
 * `/openapi.json`), as a JSON value: a stack can publish it as an Output.
 *
 * **Example** (The document, as a value)
 *
 * ```ts
 * import { Api } from "@causalog/api"
 * import { Library, LoanBook, LoansOfBook } from "./library.js"
 *
 * const DeskApi = Api.make(Library, { expose: { commands: [LoanBook], queries: [LoansOfBook] } })
 *
 * export const document = Api.openApi(DeskApi, { title: "Library desk", version: "1.0.0" })
 *
 * // ["/commands/LoanBook", "/queries/LoansOfBook", "/queries/LoansOfBook/watch"]
 * export const paths = Object.keys(document.paths)
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const openApi = (api: Any, options?: HttpOptions): OpenApi.OpenAPISpec => OpenApi.fromApi(toHttpApi(api, options))

/** The body of a request to the endpoint of `at` as JSON; a body that is not JSON is `InputInvalid`, naming it. */
const bodyOf = (
	request: HttpServerRequest.HttpServerRequest,
	at: { readonly command: string } | { readonly query: string }
): Effect.Effect<unknown, InputInvalid> =>
	Effect.flatMap(
		Effect.mapError(request.text, () => new InputInvalid({ message: "The request body could not be read.", path: [], ...at })),
		(text) =>
			Effect.try({
				try: () => (text.trim() === "" ? undefined : (JSON.parse(text) as unknown)),
				catch: () => new InputInvalid({ message: "The request body is not JSON.", path: [], ...at }),
			})
	)

interface RawRequest {
	readonly request: HttpServerRequest.HttpServerRequest
}

/** The text of a defect: an error's name and message, anything else as a string. */
const defectText = (defect: unknown): string =>
	defect instanceof Error ? `${defect.name}: ${defect.message}` : typeof defect === "string" ? defect : String(defect)

/**
 * An endpoint's answer with a defect answered 500 with its text, when the `Api` was made with `debug`; as it is
 * (500, no detail) otherwise.
 */
const withDebugDefects =
	(api: Any) =>
	<A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A | HttpServerResponse.HttpServerResponse, E, R> =>
		api.debug
			? Effect.catchDefect(self, (defect) =>
					Effect.succeed(
						HttpServerResponse.jsonUnsafe({ _tag: "Defect", message: defectText(defect) }, { status: 500 })
					)
				)
			: self

/**
 * The handler of a command's endpoint: the body, undecoded, to the command's
 * procedure (which decodes it, so a bad input is `InputInvalid`).
 */
const commandHandler =
	(api: Any, name: string) =>
	({ request }: RawRequest): Effect.Effect<unknown, unknown, unknown> =>
		Effect.flatMap(bodyOf(request, { command: name }), (payload) =>
			internalOf(api).procedures[name]!(payload, { procedure: name, headers: request.headers, payload } satisfies RequestInfo)
		).pipe(withDebugDefects(api))

/**
 * The handler of a query's endpoint: the body decoded with the parameters'
 * schema (a failure is `InputInvalid`), then the query's procedure.
 */
const queryHandler = (api: Any, query: AnyQuery) => {
	const decode = S.decodeUnknownEffect(S.toCodecJson(query.params as S.Codec<unknown>))
	return ({ request }: RawRequest): Effect.Effect<unknown, unknown, unknown> =>
		Effect.flatMap(bodyOf(request, { query: query.name }), (body) =>
			Effect.flatMap(
				Effect.mapError(decode(body), (error) => InputInvalid.fromSchemaError(error, { query: query.name }, query.params)),
				(payload) =>
					internalOf(api).procedures[query.name]!(payload, {
						procedure: query.name,
						headers: request.headers,
						payload,
					} satisfies RequestInfo)
			)
		).pipe(withDebugDefects(api))
}

/** A search parameter of the request's URL, if given. */
const searchParam = (request: HttpServerRequest.HttpServerRequest, name: string): string | undefined =>
	new URL(request.url, "http://localhost").searchParams.get(name) ?? undefined

/**
 * The handler of a query's watch endpoint: `params` (JSON) decoded with the
 * parameters' schema (a failure is `InputInvalid`), then the query's watch,
 * each answer a Server-Sent Event whose id is its position. `from` defaults
 * to the `Last-Event-ID` header.
 */
const watchHandler = (api: Any, query: AnyQuery) => {
	const decode = S.decodeUnknownEffect(S.toCodecJson(query.params as S.Codec<unknown>))
	const name = watchName(query.name)
	return ({ request }: RawRequest): Effect.Effect<unknown, unknown, unknown> =>
		Effect.gen(function* () {
			const text = searchParam(request, "params")
			const body = yield* Effect.try({
				try: () => (text === undefined || text.trim() === "" ? {} : (JSON.parse(text) as unknown)),
				catch: () => new InputInvalid({ message: "The `params` search parameter is not JSON.", query: query.name, path: [] }),
			})
			const params = yield* Effect.mapError(decode(body), (error) =>
				InputInvalid.fromSchemaError(error, { query: query.name }, query.params)
			)
			const after = searchParam(request, "after")
			const from = searchParam(request, "from") ?? request.headers["last-event-id"]
			const payload = {
				params,
				...(after === undefined ? {} : { after }),
				...(from === undefined || from === "" ? {} : { from }),
			}
			return internalOf(api).watchers[name]!(payload, { procedure: name, headers: request.headers, payload }).pipe(
				Stream.map((answer) => {
					const { position } = answer as { readonly position: string }
					return { id: position, event: "message", data: answer }
				})
			)
		})
}

const groupLayer = (
	http: HttpApi.Top,
	group: string,
	handlers: ReadonlyArray<readonly [string, (request: RawRequest) => Effect.Effect<unknown, unknown, unknown>]>
): Layer.Layer<never, never, any> =>
	HttpApiBuilder.group(http as never, group as never, (builder: any) =>
		handlers.reduce((acc, [name, handler]) => acc.handleRaw(name, handler), builder)
	) as never

/**
 * The `Api`'s endpoints and `/openapi.json` on a host's `HttpRouter`, their
 * handlers included: a host mounts it beside its other routes (the RPC group
 * of `Api.layerRpc` and the MCP endpoint of `Api.layerMcp`, say).
 *
 * **Example** (The endpoints beside a host's own route)
 *
 * ```ts
 * import { Layer } from "effect"
 * import { HttpRouter, HttpServerResponse } from "effect/http"
 * import { Memory } from "causalog/memory"
 * import { Api } from "@causalog/api"
 * import { Library, commands, library, queries } from "./library.js"
 *
 * const LibraryApi = Api.make(Library, { expose: { commands, queries } })
 * const health = HttpRouter.add("GET", "/health", HttpServerResponse.text("ok"))
 *
 * // `POST /commands/*`, `POST /queries/*`, `GET /openapi.json` and the host's `GET /health`, on one router.
 * export const Routes = Layer.mergeAll(Api.layerHttp(LibraryApi), health).pipe(Layer.provide(Memory.layer(library)))
 * export const handler = HttpRouter.toWebHandler(Routes)
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const layerHttp = <A extends Any>(
	api: A,
	options?: HttpOptions
): Layer.Layer<never, never, HttpRouter.HttpRouter | Services<A>> => {
	const http = toHttpApi(api, options)
	const { commands, queries } = definitionsOf(api)
	const groups: Array<Layer.Layer<never, never, any>> = []
	if (commands.length > 0) {
		groups.push(
			groupLayer(
				http,
				commandsGroup,
				commands.map((definition) => [definition.name, commandHandler(api, definition.name)] as const)
			)
		)
	}
	if (queries.length > 0) {
		groups.push(
			groupLayer(
				http,
				queriesGroup,
				queries.flatMap((query) => [
					[query.name, queryHandler(api, query)] as const,
					[watchName(query.name), watchHandler(api, query)] as const,
				])
			)
		)
	}
	return HttpApiBuilder.layer(http as never, { openapiPath: openApiPath }).pipe(
		Layer.provide(Layer.mergeAll(Layer.empty, ...groups)),
		Layer.provide(HttpServer.layerServices)
	) as never
}
