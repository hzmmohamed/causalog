/**
 * Request-context middleware (U01, T33): builds, per request, the services an
 * exposed command's `handle` reads (the `Actor` among them) from
 * what the request carries, and provides them to its handler.
 *
 * The middleware is a plain function of the request (its procedure, headers
 * and payload) to an Effect `Context`; a host supplies it (the serverless
 * function and Worker adapters come with the Alchemy package). It cannot refuse a request:
 * a failure of access is `access` (later), and a defect in it reaches the
 * caller as a defect with no detail (500), its cause logged on the server.
 *
 *     const AppActor = Actor.Service<{ readonly userId: string }>()
 *
 *     const fromHeader: RequestContext<Actor.Identifier> = ({ headers }) => {
 *       const userId = headers["x-user"]
 *       return Effect.succeed(Context.make(AppActor, userId === undefined ? Actor.anonymous : Actor.make({
 *         principals: { account: userId },
 *         authentication: { method: "EXTERNAL", strength: "SINGLE", at: DateTime.nowUnsafe() },
 *         app: { userId },
 *       })))
 *     }
 *
 * The context holds the library's `Actor` value (I02), with the application's
 * type as its `app` field; until the `Authentication` port (I03) a request
 * context builds it with `Actor.make` from what it trusts.
 *
 *     const served = Api.withRequestContext(LibraryApi, fromHeader)
 *
 * @module
 */
import { Effect, Stream } from "effect"

import { withoutDefectDetail } from "./Rpc.js"

import type { Context } from "effect"
import type { Headers } from "effect/http"

/** What a request-context middleware sees of a request. */
export interface Request {
	/** The name of the procedure (command or query) called. */
	readonly procedure: string
	/** The request's headers: HTTP headers over HTTP, the client's own in process. */
	readonly headers: Headers.Headers
	/** The payload as the procedure receives it, before its handler runs. */
	readonly payload: unknown
}

/**
 * A request-context middleware: the services `P` it provides, built from the
 * request, with services `R` of its own (a token verifier, say) from the host.
 */
export type RequestContext<P, R = never> = (request: Request) => Effect.Effect<Context.Context<P>, never, R>

/**
 * A procedure's handler as the `Api` keeps it: its payload and the request
 * in, its answer out.
 */
export type Handler = (payload: unknown, request: Request) => Effect.Effect<unknown, unknown, unknown>

/**
 * A streaming procedure's handler (a query's watch) as the `Api` keeps it:
 * its payload and the request in, a stream of answers out.
 */
export type StreamHandler = (payload: unknown, request: Request) => Stream.Stream<unknown, unknown, unknown>

/** `handler` with the services `context` builds from each request provided to it. */
export const provideRequestContext =
	(handler: Handler, context: RequestContext<unknown, unknown>): Handler =>
	(payload, request) =>
		context(request).pipe(
			withoutDefectDetail,
			Effect.flatMap((services) => Effect.provideContext(handler(payload, request), services))
		)

/** A streaming `handler` with the services `context` builds from each request provided to it. */
export const provideRequestContextStream =
	(handler: StreamHandler, context: RequestContext<unknown, unknown>): StreamHandler =>
	(payload, request) =>
		Stream.unwrap(
			context(request).pipe(
				withoutDefectDetail,
				Effect.map((services) => Stream.provideContext(handler(payload, request), services))
			)
		)
