/**
 * The sync RPCs' middlewares: the protocol version check (both halves) and
 * the authentication middleware: the hub half drives it from the
 * library's `Authentication` port ({@link layerAuthentication}), providing the
 * caller as `Authenticated` ({@link SyncCaller}) and as the library's `Actor`;
 * the device half sends the credentials ({@link layerCredentialsClient}).
 *
 * @module
 *
 * @since 0.1.0
 * @experimental
 */
import { Headers } from "effect/http"
import { RpcMiddleware } from "effect/rpc"
import { Context, Effect, Layer, Option, Redacted, Schema as S } from "effect"

import { Actor, Authentication, AuthenticationUnavailable } from "causalog"
import { ProtocolVersionErrorSchema, SyncAuthDenied } from "causalog/sync-ports"
import {
	checkProtocolVersion,
	parseProtocolHeader,
	PROTOCOL_VERSION,
	SYNC_PROTOCOL_HEADER,
} from "./SyncProtocol.js"

// ─── The caller ─────────────────────────────────────────────────────────────

/**
 * The authenticated caller of a sync RPC: what the host's identity provider
 * accepted (`Authentication.Authenticated`), as the authentication middleware
 * ({@link SyncAuthMiddleware}) provides it beside the caller's `Actor`. It
 * replaces version 0.1's `CurrentUser { sub, email }`.
 *
 * @since 0.1.0
 * @experimental
 */
export class SyncCaller extends Context.Service<SyncCaller, Authentication.Authenticated<unknown>>()(
	"causalog/SyncCaller"
) {}

// ─── Auth Middleware ────────────────────────────────────────────────────────

/**
 * How the authentication middleware refuses a call: `SyncAuthDenied` when the
 * credential is missing or bad (`Unauthenticated`: act on it, sign in again),
 * `AuthenticationUnavailable` when the provider could not be reached (wait;
 * a device reads it as no answer, `HubUnreachable`).
 *
 * @since 0.1.0
 * @experimental
 */
export const SyncAuthErrorSchema: S.Union<
	readonly [typeof SyncAuthDenied, typeof AuthenticationUnavailable]
> = S.Union([SyncAuthDenied, AuthenticationUnavailable])

/**
 * The authentication middleware of every sync RPC. It provides the caller
 * twice: as `Authenticated` ({@link SyncCaller}) and as the library's `Actor`,
 * which the hub hands to the host's functions (`Sync.layerHub`'s `admit` and
 * `receive`).
 *
 * @since 0.1.0
 * @experimental
 */
export class SyncAuthMiddleware extends RpcMiddleware.Service<
	SyncAuthMiddleware,
	{ provides: SyncCaller | Actor.Actor }
>()("causalog/SyncAuthMiddleware", {
	error: SyncAuthErrorSchema,
	requiredForClient: true,
}) {}

/**
 * What {@link layerAuthentication} takes.
 *
 * @since 0.1.0
 * @experimental
 */
export interface SyncAuthenticationOptions {
	/** Where the credential is read from the request's headers (a bearer token unless told otherwise). */
	readonly credential?: Authentication.CredentialOptions
	/**
	 * The caller's `Actor`, from what the provider accepted;
	 * `Authentication.toActor` (the account is the subject's id) unless given.
	 */
	readonly actor?: (authenticated: Authentication.Authenticated<unknown>) => Actor.Value<any>
}

/**
 * The hub half of {@link SyncAuthMiddleware}, driven by the `Authentication`
 * port the host provides: the request's credential (its headers; a bearer
 * token by default) is authenticated, and the call runs with the caller
 * (`SyncCaller`) and its `Actor`. No credential, or one the provider refuses,
 * is `SyncAuthDenied`; a provider that could not be reached is
 * `AuthenticationUnavailable`.
 *
 * **Example** (The hub's authentication)
 *
 * ```ts
 * import { Authentication } from "causalog"
 * import { SyncRpcMiddleware } from "@causalog/sync"
 * import { Layer } from "effect"
 *
 * declare const provider: Authentication.Provider<unknown>
 *
 * export const AuthLive = SyncRpcMiddleware.layerAuthentication().pipe(
 *   Layer.provide(Authentication.layer(provider))
 * )
 * // Layer<SyncAuthMiddleware>: each call runs as the caller's Actor
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const layerAuthentication = (
	options: SyncAuthenticationOptions = {}
): Layer.Layer<SyncAuthMiddleware, never, Authentication.Service> =>
	Layer.effect(
		SyncAuthMiddleware,
		Effect.map(Authentication.Service, (provider) =>
			((effect, { headers }) =>
				Option.match(Authentication.credentialOf(headers, options.credential), {
					onNone: () => Effect.fail(new SyncAuthDenied()),
					onSome: (credential) =>
						provider.authenticate(credential).pipe(
							Effect.catchTag("Unauthenticated", () => Effect.fail(new SyncAuthDenied())),
							Effect.flatMap((authenticated) =>
								effect.pipe(
									Effect.provideService(SyncCaller, authenticated),
									Actor.provide(options.actor?.(authenticated) ?? Authentication.toActor(authenticated))
								)
							)
						),
				})
			)
		)
	)

/**
 * The device half of {@link SyncAuthMiddleware}: sends `headers` (the host's
 * credentials) with every RPC.
 *
 * **Example** (Sending a device's credentials)
 *
 * ```ts
 * import { SyncRpcMiddleware } from "@causalog/sync"
 *
 * declare const apiKey: string
 *
 * export const CredentialsLive = SyncRpcMiddleware.layerCredentialsClient({ "x-api-key": apiKey })
 * // every RPC the device sends carries `x-api-key`
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const layerCredentialsClient = (headers: Readonly<Record<string, string>>) =>
	RpcMiddleware.layerClient(SyncAuthMiddleware, ({ request, next }) =>
		next({ ...request, headers: Headers.setAll(request.headers, headers) })
	)

/**
 * {@link layerCredentialsClient} sending `token` as `authorization: Bearer <token>`.
 *
 * **Example** (Sending a bearer token)
 *
 * ```ts
 * import { SyncRpcMiddleware } from "@causalog/sync"
 * import { Redacted } from "effect"
 *
 * declare const token: Redacted.Redacted<string>
 *
 * export const BearerLive = SyncRpcMiddleware.layerBearerClient(token)
 * // every RPC carries `authorization: Bearer <token>`
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const layerBearerClient = (token: string | Redacted.Redacted<string>) =>
	layerCredentialsClient({ authorization: `Bearer ${Redacted.isRedacted(token) ? Redacted.value(token) : token}` })

// ─── Protocol version middleware ────────────────────────────────────────────

/**
 * Refuses every RPC whose `x-causalog-protocol` header names a version outside
 * the hub's window (`docs/spec/sync-protocol.md` §3): a missing or unreadable
 * header is `ProtocolTooOld`, so a device that skipped the handshake cannot
 * slip through. `Handshake` is outside it: it carries the version in its body.
 *
 * @since 0.1.0
 * @experimental
 */
export class SyncProtocolMiddleware extends RpcMiddleware.Service<SyncProtocolMiddleware>()(
	"causalog/SyncProtocolMiddleware",
	{ error: ProtocolVersionErrorSchema, requiredForClient: true }
) {}

/**
 * The hub half of {@link SyncProtocolMiddleware}; `SyncRpcServer.layer` provides it.
 *
 * @since 0.1.0
 * @experimental
 */
export const layerProtocol = Layer.succeed(SyncProtocolMiddleware, (effect, { headers }) => {
	const refused = checkProtocolVersion(parseProtocolHeader(headers[SYNC_PROTOCOL_HEADER]))
	return refused === undefined ? effect : Effect.fail(refused)
})

/**
 * The device half of {@link SyncProtocolMiddleware}: sends `version` (this
 * code's `PROTOCOL_VERSION` by default) in the header of every RPC that needs it.
 *
 * **Example** (The device's middlewares)
 *
 * ```ts
 * import { SyncRpcMiddleware } from "@causalog/sync"
 * import { Layer, Redacted } from "effect"
 *
 * declare const token: Redacted.Redacted<string>
 *
 * export const DeviceMiddlewares = Layer.mergeAll(
 *   SyncRpcMiddleware.layerProtocolClient(),
 *   SyncRpcMiddleware.layerBearerClient(token)
 * )
 * // every RPC but Handshake carries `x-causalog-protocol`, set to PROTOCOL_VERSION
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const layerProtocolClient = (version: number = PROTOCOL_VERSION) =>
	RpcMiddleware.layerClient(SyncProtocolMiddleware, ({ request, next }) =>
		next({ ...request, headers: Headers.set(request.headers, SYNC_PROTOCOL_HEADER, String(version)) })
	)

