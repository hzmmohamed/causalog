/**
 * The sync RPCs' middlewares: the protocol version check (both halves) and
 * the authentication middleware (I03): the hub half drives it from the
 * library's `Authentication` port ({@link syncAuthentication}), providing the
 * caller as `Authenticated` ({@link SyncCaller}) and as the library's `Actor`;
 * the device half sends the credentials ({@link syncCredentialsClient}).
 *
 * @module
 */
import { Headers } from "effect/http"
import { RpcMiddleware } from "effect/rpc"
import { Context, Effect, Layer, Option, Redacted, Schema as S } from "effect"

import { Actor, Authentication, AuthenticationUnavailable } from "causalog"
import { ProtocolVersionErrorSchema, SyncAuthDenied } from "causalog/internal"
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
 * replaces version 0.1's `CurrentUser { sub, email }` (I03).
 */
export class SyncCaller extends Context.Service<SyncCaller, Authentication.Authenticated<unknown>>()(
	"@causalog/SyncCaller"
) {}

// ─── Auth Middleware ────────────────────────────────────────────────────────

/**
 * How the authentication middleware refuses a call: `SyncAuthDenied` when the
 * credential is missing or bad (`Unauthenticated`: act on it, sign in again),
 * `AuthenticationUnavailable` when the provider could not be reached (wait;
 * a device reads it as no answer, `HubUnreachable`).
 */
export const SyncAuthErrorSchema: S.Union<
	readonly [typeof SyncAuthDenied, typeof AuthenticationUnavailable]
> = S.Union([SyncAuthDenied, AuthenticationUnavailable])

/**
 * The authentication middleware of every sync RPC. It provides the caller
 * twice: as `Authenticated` ({@link SyncCaller}) and as the library's `Actor`,
 * which the hub hands to the host's functions (`Sync.hub`'s `admit` and
 * `receive`).
 */
export class SyncAuthMiddleware extends RpcMiddleware.Service<
	SyncAuthMiddleware,
	{ provides: SyncCaller | Actor.Identifier }
>()("@causalog/SyncAuthMiddleware", {
	error: SyncAuthErrorSchema,
	requiredForClient: true,
}) {}

/** What {@link syncAuthentication} takes. */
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
 */
export const syncAuthentication = (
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
 */
export const syncCredentialsClient = (headers: Readonly<Record<string, string>>) =>
	RpcMiddleware.layerClient(SyncAuthMiddleware, ({ request, next }) =>
		next({ ...request, headers: Headers.setAll(request.headers, headers) })
	)

/** {@link syncCredentialsClient} sending `token` as `authorization: Bearer <token>`. */
export const syncBearerClient = (token: string | Redacted.Redacted<string>) =>
	syncCredentialsClient({ authorization: `Bearer ${Redacted.isRedacted(token) ? Redacted.value(token) : token}` })

// ─── Protocol version middleware ────────────────────────────────────────────

/**
 * Refuses every RPC whose `x-causalog-protocol` header names a version outside
 * the hub's window (`docs/spec/sync-protocol.md` §3): a missing or unreadable
 * header is `ProtocolTooOld`, so a device that skipped the handshake cannot
 * slip through. `Handshake` is outside it: it carries the version in its body.
 */
export class SyncProtocolMiddleware extends RpcMiddleware.Service<SyncProtocolMiddleware>()(
	"@causalog/SyncProtocolMiddleware",
	{ error: ProtocolVersionErrorSchema, requiredForClient: true }
) {}

/** The hub half of {@link SyncProtocolMiddleware}; `EventSyncHandlers` provides it. */
export const SyncProtocolCheck = Layer.succeed(SyncProtocolMiddleware, (effect, { headers }) => {
	const refused = checkProtocolVersion(parseProtocolHeader(headers[SYNC_PROTOCOL_HEADER]))
	return refused === undefined ? effect : Effect.fail(refused)
})

/**
 * The device half of {@link SyncProtocolMiddleware}: sends `version` (this
 * code's `PROTOCOL_VERSION` by default) in the header of every RPC that needs it.
 */
export const syncProtocolClient = (version: number = PROTOCOL_VERSION) =>
	RpcMiddleware.layerClient(SyncProtocolMiddleware, ({ request, next }) =>
		next({ ...request, headers: Headers.set(request.headers, SYNC_PROTOCOL_HEADER, String(version)) })
	)

/** {@link syncProtocolClient} at this code's version. */
export const SyncProtocolClient = syncProtocolClient()
