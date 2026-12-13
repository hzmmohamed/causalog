/**
 * The `Authentication` port (I03, DR-27, DR-40; `docs/architecture/authentication.md` §5):
 * one interface every identity provider implements. A request's
 * {@link Credential} becomes {@link Authenticated}, or fails with one of two
 * errors kept apart on purpose:
 *
 * - {@link Unauthenticated}: the credential is bad (missing, malformed,
 *   expired, unknown). Act on it: sign in again. HTTP 401.
 * - {@link AuthenticationUnavailable}: the provider (its key set, its session
 *   store) could not be reached. Wait: the same credential may be good. HTTP 503.
 *
 * The provider never sees the policy: `Authenticated` carries who signed in and
 * how, and claims typed by the provider, never roles or grants. The host turns
 * it into the library's `Actor` ({@link toActor}) once per request.
 *
 * Layers take values (the Alchemy amendment): {@link layer} takes a provider
 * built from values the host passes; nothing here reads the environment.
 *
 * @example
 * ```ts
 * import { Actor, Authentication } from "causalog"
 *
 * const provider = Authentication.oneOf(
 *   Authentication.test({ "token-mary": { subject: "mary" } }),
 *   oidc,                                              // any other provider
 * )
 * const AuthLive = Authentication.layer(provider)
 *
 * const actor = Effect.gen(function* () {
 *   const authenticated = yield* Authentication.authenticate(Authentication.bearer("token-mary"))
 *   return Authentication.toActor(authenticated)   // account "mary", method EXTERNAL, strength SINGLE
 * })
 * ```
 *
 * @module
 */
import { Context, DateTime, Effect, Layer, Option, Redacted, Schema as S } from "effect"

import * as Actor from "./Actor.js"

import type { Method, Principals, Strength } from "./access/Subject.js"

// Credentials.

/** A session cookie's value. */
export interface CookieCredential {
	readonly _tag: "Cookie"
	readonly value: Redacted.Redacted<string>
}

/** A bearer token (`Authorization: Bearer …`): an access token, a session token. */
export interface BearerCredential {
	readonly _tag: "Bearer"
	readonly token: Redacted.Redacted<string>
}

/** A service key: its id and its secret. */
export interface ServiceKeyCredential {
	readonly _tag: "ServiceKey"
	readonly id: string
	readonly secret: Redacted.Redacted<string>
}

/**
 * What a request presents to prove who it is. A signed challenge from a device
 * key joins these with device keys (I12, milestone 0.4).
 */
export type Credential = CookieCredential | BearerCredential | ServiceKeyCredential

/** A session cookie's value as a {@link Credential}. */
export const cookie = (value: string | Redacted.Redacted<string>): CookieCredential => ({
	_tag: "Cookie",
	value: Redacted.isRedacted(value) ? value : Redacted.make(value),
})

/** A bearer token as a {@link Credential}. */
export const bearer = (token: string | Redacted.Redacted<string>): BearerCredential => ({
	_tag: "Bearer",
	token: Redacted.isRedacted(token) ? token : Redacted.make(token),
})

/** A service key as a {@link Credential}. */
export const serviceKey = (id: string, secret: string | Redacted.Redacted<string>): ServiceKeyCredential => ({
	_tag: "ServiceKey",
	id,
	secret: Redacted.isRedacted(secret) ? secret : Redacted.make(secret),
})

/** Where {@link credentialOf} looks for a credential in a request's headers. */
export interface CredentialOptions {
	/**
	 * The name of the session cookie to read from the `cookie` header; no
	 * cookie is read unless it is given.
	 */
	readonly cookie?: string
	/**
	 * The header that carries a service key as `<id>:<secret>`; no service key
	 * is read unless it is given.
	 */
	readonly serviceKeyHeader?: string
}

/** A request's headers, as the HTTP and RPC layers hold them (names in lower case). */
export type Headers = { readonly [name: string]: string | undefined }

const cookieNamed = (header: string, name: string): string | undefined => {
	for (const part of header.split(";")) {
		const at = part.indexOf("=")
		if (at > 0 && part.slice(0, at).trim() === name) return decodeURIComponent(part.slice(at + 1).trim())
	}
	return undefined
}

/**
 * The credential a request's headers present, in this order: a bearer token
 * (`authorization: Bearer …`), a service key (the header `serviceKeyHeader`
 * names), a session cookie (the cookie `cookie` names). `None` when there is
 * none; a malformed one is still returned, for the provider to refuse.
 */
export const credentialOf = (headers: Headers, options: CredentialOptions = {}): Option.Option<Credential> => {
	const authorization = headers["authorization"]
	if (authorization !== undefined) {
		const match = /^Bearer\s+(.+)$/i.exec(authorization.trim())
		if (match !== null) return Option.some(bearer(match[1]!))
	}
	if (options.serviceKeyHeader !== undefined) {
		const value = headers[options.serviceKeyHeader.toLowerCase()]
		if (value !== undefined) {
			const at = value.indexOf(":")
			return Option.some(at < 0 ? serviceKey(value, "") : serviceKey(value.slice(0, at), value.slice(at + 1)))
		}
	}
	if (options.cookie !== undefined) {
		const header = headers["cookie"]
		const value = header === undefined ? undefined : cookieNamed(header, options.cookie)
		if (value !== undefined) return Option.some(cookie(value))
	}
	return Option.none()
}

// What a provider delivers.

/** Who signed in, as the provider names it: stable, opaque, never an address. */
export interface Subject {
	readonly issuer: string
	readonly id: string
}

/**
 * A credential a provider accepted: who (`subject`), how (`method`,
 * `strength`), when the ceremony happened (`at`, not when the token was
 * checked), and the claims the provider's schema types (verified addresses,
 * groups). Never a role or a grant: those are events (authorization §2).
 */
export interface Authenticated<Claims = {}> {
	readonly subject: Subject
	readonly method: Method
	readonly strength: Strength
	readonly at: DateTime.Utc
	/** The provider's session record id, not the token. */
	readonly session?: string | undefined
	/** The id of the key whose possession was proved, when one was. */
	readonly key?: string | undefined
	readonly expiresAt?: DateTime.Utc | undefined
	/** Whom the subject acts for (impersonation, delegation). */
	readonly actingFor?: Subject | undefined
	readonly claims: Claims
}

/**
 * The credential is bad: missing, malformed, expired or unknown. Act on it
 * (sign in again); waiting does not help. Deliberately without detail: an
 * unauthenticated caller is not told which.
 */
export class Unauthenticated extends S.TaggedError<Unauthenticated>()("Unauthenticated", {}) {}

/**
 * The provider could not be reached (its key set, its session store): the
 * credential was not judged. Wait and repeat; never answered as
 * {@link Unauthenticated} ("a key-fetch failure is a 5xx, never a 401").
 */
export class AuthenticationUnavailable extends S.TaggedError<AuthenticationUnavailable>()(
	"AuthenticationUnavailable",
	{}
) {}

/** How authenticating a credential fails. */
export type AuthenticationError = Unauthenticated | AuthenticationUnavailable

/** An identity provider: what every provider implements. */
export interface Provider {
	readonly authenticate: (credential: Credential) => Effect.Effect<Authenticated<unknown>, AuthenticationError>
}

/** The `Authentication` service: the host's provider, in an Effect's environment. */
export class Service extends Context.Service<Service, Provider>()("causalog/Authentication") {}

/** A provider from its `authenticate` function. */
export const make = (authenticate: Provider["authenticate"]): Provider => ({ authenticate })

/** The {@link Service} with `provider`: a value, built by the host (nothing read from the environment). */
export const layer = (provider: Provider): Layer.Layer<Service> => Layer.succeed(Service, provider)

/** Authenticates `credential` with the provider in the environment. */
export const authenticate = (credential: Credential): Effect.Effect<Authenticated<unknown>, AuthenticationError, Service> =>
	Effect.flatMap(Service, (provider) => provider.authenticate(credential))

/**
 * The providers tried in order; the first that accepts the credential
 * answers. A provider that refuses it ({@link Unauthenticated}) passes it to
 * the next. When none accepts it, the answer is {@link AuthenticationUnavailable}
 * if any provider could not be reached (it might have accepted it), and
 * {@link Unauthenticated} otherwise. With no providers, every credential is
 * refused.
 */
export const oneOf = (...providers: ReadonlyArray<Provider>): Provider =>
	make((credential) => {
		const loop = (index: number, unavailable: boolean): Effect.Effect<Authenticated<unknown>, AuthenticationError> =>
			index >= providers.length
				? Effect.fail(unavailable ? new AuthenticationUnavailable() : new Unauthenticated())
				: providers[index]!.authenticate(credential).pipe(
						Effect.catchTag("Unauthenticated", () => loop(index + 1, unavailable)),
						Effect.catchTag("AuthenticationUnavailable", () => loop(index + 1, true))
					)
		return loop(0, false)
	})

// The test provider.

/** What {@link test} answers for a secret: who it authenticates, every other field defaulted. */
export interface TestIdentity extends Partial<Omit<Authenticated<unknown>, "subject">> {
	/** The subject: an id (issuer `"test"`), or the issuer and the id. */
	readonly subject: string | Subject
}

/** A row of {@link test}'s table: an identity, or `"unavailable"` for a provider that cannot be reached. */
export type TestEntry = TestIdentity | "unavailable"

const epoch = DateTime.makeUnsafe(0)

/** The secret a credential presents: the token, the cookie's value, or the service key as `<id>:<secret>`. */
const secretOf = (credential: Credential): string => {
	switch (credential._tag) {
		case "Bearer":
			return Redacted.value(credential.token)
		case "Cookie":
			return Redacted.value(credential.value)
		case "ServiceKey":
			return `${credential.id}:${Redacted.value(credential.secret)}`
	}
}

/**
 * A provider driven by a table, for tests: each key is a secret (a bearer
 * token, a cookie's value, or a service key as `<id>:<secret>`), each value
 * the identity it authenticates (issuer `"test"`, method `EXTERNAL`, strength
 * `SINGLE`, at the epoch, no claims, unless given) or `"unavailable"`. A secret
 * the table does not hold is {@link Unauthenticated}.
 *
 * ```ts
 * Authentication.test({ "token-mary": { subject: "mary" }, "token-down": "unavailable" })
 * ```
 */
export const test = (table: { readonly [secret: string]: TestEntry }): Provider =>
	make((credential) => {
		const secret = secretOf(credential)
		const entry = Object.hasOwn(table, secret) ? table[secret] : undefined
		if (entry === undefined) return Effect.fail(new Unauthenticated())
		if (entry === "unavailable") return Effect.fail(new AuthenticationUnavailable())
		const { subject, ...rest } = entry
		return Effect.succeed({
			method: "EXTERNAL",
			strength: "SINGLE",
			at: epoch,
			claims: {},
			...rest,
			subject: typeof subject === "string" ? { issuer: "test", id: subject } : subject,
		})
	})

// To the actor.

/** What {@link toActor} takes besides the authenticated value. */
export interface ToActorOptions<Claims, App> {
	/**
	 * The actor's principal ids. By default the account is the subject's id, as
	 * the provider gives it (`account` is the default principal, DR-40); computed
	 * principal ids are I04.
	 */
	readonly principals?: (authenticated: Authenticated<Claims>) => Principals
	/** The application's own value (`Actor.Value`'s `app`); `undefined` unless given. */
	readonly app?: (authenticated: Authenticated<Claims>) => App
}

/**
 * The library's `Actor` (a person) for a credential a provider accepted: its
 * principals (the account is the subject's id unless `principals` says
 * otherwise), its authentication context (method, strength, when, session,
 * key) and whom it acts for. The host's request context calls it once per
 * request.
 */
export const toActor = <Claims, App = undefined>(
	authenticated: Authenticated<Claims>,
	options: ToActorOptions<Claims, App> = {}
): Actor.Person<App> | Actor.BreakGlass<App> =>
	Actor.make({
		principals: options.principals?.(authenticated) ?? { account: authenticated.subject.id },
		authentication: {
			method: authenticated.method,
			strength: authenticated.strength,
			at: authenticated.at,
			...(authenticated.session === undefined ? {} : { session: authenticated.session }),
			...(authenticated.key === undefined ? {} : { key: authenticated.key }),
		},
		...(authenticated.actingFor === undefined ? {} : { actingFor: { account: authenticated.actingFor.id } }),
		app: options.app?.(authenticated) as App,
	})
