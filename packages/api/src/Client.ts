/**
 * The typed clients of an `Api`, both typed from its
 * declaration: one procedure per exposed command and query, their inputs,
 * answers and refusals as the `Api` declares them.
 *
 *     const client = yield* Api.clientHttp(LibraryApi, { baseUrl: "https://library.example" })
 *     const local = Api.clientInProcess(LibraryApi)
 *
 *     yield* client.LoanBook({ book, member, day })   // over HTTP
 *     yield* local.LoanBook({ book, member, day })    // in process: needs the store
 *     client["LoansOfBook.watch"]({ params: { book } })   // a Stream of answers
 *
 * `clientHttp` calls the `Api`'s RPC group over HTTP with NDJSON (what
 * `Api.layerRpc`, `Api.layer` and `Api.toWebHandler` serve); a refusal arrives as its
 * error catalogue tag, decoded to its class. `clientInProcess` calls the
 * handlers directly, in the caller's fiber: its calls need what the handlers
 * need (`Api.Services`), the store among them, from the caller.
 *
 * @module
 */
import { Effect, Layer } from "effect"

import type { Stream } from "effect"
import { FetchHttpClient, Headers, HttpClient, HttpClientRequest } from "effect/http"
import { RpcClient, RpcSerialization } from "effect/rpc"

import { internalOf } from "./Internal.js"
import type { Any, Services, RpcsOf } from "./Api.js"
import type { Scope } from "effect"
import type { Rpc, RpcClientError, RpcGroup } from "effect/rpc"

/**
 * Options of `clientHttp`.
 *
 * @since 0.1.0
 * @public
 */
export interface ClientHttpOptions {
	/** Where the host serves the `Api`: its origin, and any path prefix. */
	readonly baseUrl: string
	/** The path of the RPC group under `baseUrl`; `/rpc` (`Api.rpcPath`) unless the host chose another. */
	readonly path?: string
	/**
	 * HTTP headers sent with every call (a bearer token the request-context
	 * middleware reads, say). A call's own `{ headers }` are added to them; a
	 * name given in both reaches the middleware with both values joined.
	 */
	readonly headers?: Headers.Input
	/** The `fetch` to call: the global one unless given (a Worker's service binding, a test's handler). */
	readonly fetch?: typeof globalThis.fetch
}

/**
 * The client `clientHttp` gives for the `Api` `A`: one method per command and
 * query `A` exposes, and a `<name>.watch` per query, so calling one it does
 * not expose is a type error.
 *
 * @since 0.1.0
 * @public
 */
export type Client<A extends Any> = RpcClient.RpcClient<RpcsOf<A>, RpcClientError.RpcClientError>

/**
 * A client of the `Api` over HTTP: one method per exposed command and query,
 * typed by the declaration. A transport failure is an `RpcClientError`.
 *
 * **Example** (A command, then a query, over HTTP)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Memory } from "causalog/memory"
 * import { Api } from "@causalog/api"
 * import { Library, commands, library, queries } from "./library.js"
 *
 * const LibraryApi = Api.make(Library, { expose: { commands, queries } })
 * // The server, in process: its `fetch` stands in for the network. Leave `fetch` out to call a real host.
 * const server = Api.toWebHandler(LibraryApi, Memory.layer(library))
 *
 * export const program = Effect.gen(function* () {
 *   const client = yield* Api.clientHttp(LibraryApi, {
 *     baseUrl: "https://library.example",
 *     fetch: (input, init) => server.fetch(new Request(input, init)),
 *   })
 *   const added = yield* client.BookAdded({ title: "Seeing Like a State", isbn: "978-0300078152" })
 *   const answer = yield* client.EverLoaned({ book: added.ids.bookAdded })
 *   return answer.value // false: added, never lent
 * }).pipe(Effect.scoped)
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const clientHttp = <A extends Any>(
	api: A,
	options: ClientHttpOptions
): Effect.Effect<Client<A>, never, Scope.Scope> => {
	const url = `${options.baseUrl.replace(/\/+$/, "")}${options.path ?? "/rpc"}`
	const headers = options.headers === undefined ? undefined : Headers.fromInput(options.headers)
	const fetch = options.fetch
	const transformClient = <E, R>(client: HttpClient.HttpClient.With<E, R>): HttpClient.HttpClient.With<E, R> => {
		const withHeaders =
			headers === undefined ? client : HttpClient.mapRequest(client, HttpClientRequest.setHeaders(headers))
		// The fetch client reads `Fetch` from the fiber making the request.
		return fetch === undefined
			? withHeaders
			: HttpClient.transform(withHeaders, (effect) => Effect.provideService(effect, FetchHttpClient.Fetch, fetch))
	}
	return RpcClient.make(api.group as RpcGroup.RpcGroup<Rpc.Any>).pipe(
		Effect.provide(
			RpcClient.layerProtocolHttp({ url, transformClient }).pipe(
				Layer.provide([FetchHttpClient.layer, RpcSerialization.layerNdjson])
			)
		)
	) as never
}

/**
 * A client of the `Api` in process: one method per exposed command and query,
 * and per query's watch (a `Stream`), each the procedure's handler, needing
 * `R` from the caller.
 *
 * @since 0.1.0
 * @public
 */
export type InProcessClient<Rpcs extends Rpc.Any, R> = {
	readonly [Current in Rpcs as Current["_tag"]]: (
		input: Rpc.PayloadConstructor<Current>
	) => Rpc.Success<Current> extends Stream.Stream<infer A, infer E, any>
		? Stream.Stream<A, E, R>
		: Effect.Effect<Rpc.Success<Current>, Rpc.Error<Current>, R>
}

/**
 * A client of the `Api` that calls its handlers directly, with no
 * serialization: the same procedures, inputs, answers and refusals as
 * `clientHttp`. `headers` is what the request-context middleware sees as the
 * request's headers.
 *
 * **Example** (A refusal, typed by the command)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Memory } from "causalog/memory"
 * import { Api } from "@causalog/api"
 * import { Library, LoanBook, commands, library, queries } from "./library.js"
 *
 * const client = Api.clientInProcess(Api.make(Library, { expose: { commands, queries } }))
 *
 * // Its calls need the store (`Api.Services`): one memory store for the whole program.
 * export const program = Effect.gen(function* () {
 *   const book = (yield* client.BookAdded({ title: "Seeing Like a State", isbn: "978-0300078152" })).ids.bookAdded
 *   const member = (yield* client.MemberRegistered({ name: "Mary" })).ids.memberRegistered
 *   yield* client.LoanBook({ book, member, day: "2026-12-14" })
 *   const refused: Api.FailureOf<typeof LoanBook> = yield* Effect.flip(client.LoanBook({ book, member, day: "2026-12-15" }))
 *   return refused._tag // "BookAlreadyLoaned": the first loan is open
 * }).pipe(Effect.provide(Memory.layer(library)))
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const clientInProcess = <A extends Any>(
	api: A,
	options?: { readonly headers?: Headers.Input }
): InProcessClient<RpcsOf<A>, Services<A>> => {
	const headers = Headers.fromInput(options?.headers)
	const { procedures, watchers } = internalOf(api)
	return Object.fromEntries(
		Object.entries({ ...procedures, ...watchers }).map(([procedure, handler]) => [
			procedure,
			(payload: unknown) => handler(payload, { procedure, headers, payload }),
		])
	) as never
}
