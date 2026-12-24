/**
 * Request-context middleware: builds, per request, the services an
 * exposed command's `handle` reads (the `Actor` among them) from
 * what the request carries, and provides them to its handler.
 *
 * The middleware is a plain function of the request (its procedure, headers
 * and payload) to an Effect `Context`; a host supplies it (the serverless
 * function and Worker adapters come with the Alchemy package). It refuses a
 * request only for authentication: `Unauthenticated` (401) or
 * `AuthenticationUnavailable` (503), which every procedure declares. A failure
 * of access is `access` (later), and a defect in it reaches the caller as a
 * defect with no detail (500), its cause logged on the server.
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
 * The context holds the library's `Actor` value, with the application's
 * type as its `app` field. {@link authenticated} builds that context from the
 * `Authentication` port, which is what `Api.withAuthentication` does.
 *
 *     const served = Api.withRequestContext(LibraryApi, fromHeader)
 *
 * @module
 */
import { Context, Effect, Option, Stream } from "effect"
import { Actor, Authentication, Unauthenticated } from "causalog"

import { withoutDefectDetail } from "./Rpc.js"

import type { RequestError } from "./Rpc.js"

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
export type RequestContext<P, R = never> = (
	request: Request
) => Effect.Effect<Context.Context<P>, RequestError, R>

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

/** `handler` with the services `context` builds from each request provided to it (a defect's detail kept with `debug`). */
export const provideRequestContext =
	(handler: Handler, context: RequestContext<unknown, unknown>, debug = false): Handler =>
	(payload, request) =>
		context(request).pipe(
			withoutDefectDetail(debug),
			Effect.flatMap((services) => Effect.provideContext(handler(payload, request), services))
		)

/** A streaming `handler` with the services `context` builds from each request provided to it. */
export const provideRequestContextStream =
	(handler: StreamHandler, context: RequestContext<unknown, unknown>, debug = false): StreamHandler =>
	(payload, request) =>
		Stream.unwrap(
			context(request).pipe(
				withoutDefectDetail(debug),
				Effect.map((services) => Stream.provideContext(handler(payload, request), services))
			)
		)

/** What {@link authenticated} takes. */
export interface AuthenticatedOptions<App> {
	/** Where the credential is read from the request's headers (a bearer token unless told otherwise). */
	readonly credential?: Authentication.CredentialOptions
	/**
	 * The request's `Actor`, from what the provider accepted;
	 * `Authentication.toActor` (the account is the subject's id) unless given.
	 */
	readonly actor?: (authenticated: Authentication.Authenticated<unknown>) => Actor.Value<App>
	/**
	 * Whether a request that presents no credential runs as `Actor.anonymous`
	 * (a refused credential is still `Unauthenticated`); `false` by default: it
	 * is `Unauthenticated`.
	 */
	readonly anonymous?: boolean
}

/**
 * The request context of the `Authentication` port: the request's
 * credential (from its headers) authenticated by the provider in the
 * environment, and the `Actor` built from it. No credential is
 * `Unauthenticated` (or the anonymous actor, with `anonymous: true`); a
 * provider that could not be reached is `AuthenticationUnavailable`.
 */
export const authenticated =
	<App = undefined>(
		options: AuthenticatedOptions<App> = {}
	): RequestContext<Actor.Identifier, Authentication.Service> =>
	({ headers }) =>
		Option.match(Authentication.credentialOf(headers, options.credential), {
			onNone: () =>
				options.anonymous === true
					? Effect.succeed(Context.make(Actor.Any, Actor.anonymous))
					: Effect.fail(new Unauthenticated()),
			onSome: (credential) =>
				Effect.map(Authentication.authenticate(credential), (who) =>
					Context.make(Actor.Any, options.actor?.(who) ?? Authentication.toActor(who))
				),
		})
