/**
 * The `Authentication` port (DR-27, DR-40; `docs/architecture/authentication.md` §5):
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
 * **Example** (Turning a request's headers into an actor)
 *
 * ```ts
 * import { Effect, Option } from "effect"
 * import { Authentication, Unauthenticated } from "causalog"
 *
 * // Any provider is a value: the test one here, an OpenID Connect one in production.
 * const provider = Authentication.test({ "token-mary": { subject: "mary" } })
 *
 * const actorOf = (headers: Authentication.Headers) =>
 *   Effect.gen(function* () {
 *     const credential = yield* Option.match(Authentication.credentialOf(headers), {
 *       onNone: () => Effect.fail(new Unauthenticated()),
 *       onSome: Effect.succeed,
 *     })
 *     return Authentication.toActor(yield* Authentication.authenticate(credential))
 *   })
 *
 * Effect.runPromise(
 *   actorOf({ authorization: "Bearer token-mary" }).pipe(Effect.provide(Authentication.layer(provider)))
 * ).then((actor) => console.log(actor.principals.account)) // mary
 * ```
 *
 * @module
 *
 * @since 0.1.0
 * @public
 */
import { Context, DateTime, Effect, Layer, Option, Redacted, Schema as S } from "effect"

import * as Actor from "./Actor.js"
import { AuthenticationUnavailable, Unauthenticated } from "./StoreErrors.js"

import type { Method, Principals, Strength } from "./access/Subject.js"

// Credentials.

/**
 * A session cookie's value.
 *
 * @since 0.1.0
 * @public
 */
export interface CookieCredential {
	readonly _tag: "Cookie"
	readonly value: Redacted.Redacted<string>
}

/**
 * A bearer token (`Authorization: Bearer …`): an access token, a session token.
 *
 * @since 0.1.0
 * @public
 */
export interface BearerCredential {
	readonly _tag: "Bearer"
	readonly token: Redacted.Redacted<string>
}

/**
 * A service key: its id and its secret.
 *
 * @since 0.1.0
 * @public
 */
export interface ServiceKeyCredential {
	readonly _tag: "ServiceKey"
	readonly id: string
	readonly secret: Redacted.Redacted<string>
}

/**
 * What a request presents to prove who it is: a {@link CookieCredential}, a
 * {@link BearerCredential} or a {@link ServiceKeyCredential}. A signed
 * challenge from a device key joins these with device keys (milestone 0.4).
 * The same union as {@link Credential}'s type; write a credential's type as
 * `Authentication.AnyCredential`, since `Authentication.Credential` is also
 * the value that builds them.
 *
 * @since 0.1.0
 * @public
 */
export type AnyCredential = CookieCredential | BearerCredential | ServiceKeyCredential

/** {@link AnyCredential}, under the name of the value that builds them. */
export type Credential = AnyCredential

const redacted = (value: string | Redacted.Redacted<string>): Redacted.Redacted<string> =>
	Redacted.isRedacted(value) ? value : Redacted.make(value)

/**
 * The credentials, built: `Credential.bearer(token)` (a bearer token),
 * `Credential.cookie(value)` (a session cookie's value) and
 * `Credential.serviceKey(id, secret)` (a service key). A secret given as a
 * `Redacted` is kept as it is.
 *
 * @since 0.1.0
 * @public
 */
export const Credential = {
	/** A session cookie's value as a credential. */
	cookie: (value: string | Redacted.Redacted<string>): CookieCredential => ({ _tag: "Cookie", value: redacted(value) }),
	/** A bearer token as a credential. */
	bearer: (token: string | Redacted.Redacted<string>): BearerCredential => ({ _tag: "Bearer", token: redacted(token) }),
	/** A service key as a credential. */
	serviceKey: (id: string, secret: string | Redacted.Redacted<string>): ServiceKeyCredential => ({
		_tag: "ServiceKey",
		id,
		secret: redacted(secret),
	}),
} as const

/**
 * Where {@link credentialOf} looks for a credential in a request's headers.
 *
 * @since 0.1.0
 * @public
 */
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

/**
 * A request's headers, as the HTTP and RPC layers hold them (names in lower case).
 *
 * @since 0.1.0
 * @public
 */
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
 *
 * **Example** (Reading the credential a request presents)
 *
 * ```ts
 * import { Authentication } from "causalog"
 *
 * const headers = { cookie: "theme=dark; session=s-42", "x-service-key": "desk-3:secret" }
 *
 * const credential = Authentication.credentialOf(headers, { cookie: "session", serviceKeyHeader: "X-Service-Key" })
 * console.log(credential._tag === "Some" ? credential.value._tag : "none") // ServiceKey (a service key comes before a cookie)
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const credentialOf = (
	headers: Headers,
	options: CredentialOptions = {}
): Option.Option<AnyCredential> => {
	const authorization = headers["authorization"]
	if (authorization !== undefined) {
		const match = /^Bearer\s+(.+)$/i.exec(authorization.trim())
		if (match !== null) return Option.some(Credential.bearer(match[1]!))
	}
	if (options.serviceKeyHeader !== undefined) {
		const value = headers[options.serviceKeyHeader.toLowerCase()]
		if (value !== undefined) {
			const at = value.indexOf(":")
			return Option.some(
				at < 0 ? Credential.serviceKey(value, "") : Credential.serviceKey(value.slice(0, at), value.slice(at + 1))
			)
		}
	}
	if (options.cookie !== undefined) {
		const header = headers["cookie"]
		const value = header === undefined ? undefined : cookieNamed(header, options.cookie)
		if (value !== undefined) return Option.some(Credential.cookie(value))
	}
	return Option.none()
}

// What a provider delivers.

/**
 * Who signed in, as the provider names it: stable, opaque, never an address.
 * Not an `Actor`'s subject: the host turns it into one ({@link toActor}).
 *
 * @since 0.1.0
 * @public
 */
export interface SignedIn {
	readonly issuer: string
	readonly id: string
}

/**
 * A credential a provider accepted: who (`subject`), how (`method`,
 * `strength`), when the ceremony happened (`at`, not when the token was
 * checked), and the claims the provider's schema types (verified addresses,
 * groups). Never a role or a grant: those are events (authorization §2).
 *
 * @since 0.1.0
 * @public
 */
export interface Authenticated<Claims = {}> {
	readonly subject: SignedIn
	readonly method: Method
	readonly strength: Strength
	readonly at: DateTime.Utc
	/** The provider's session record id, not the token. */
	readonly session?: string | undefined
	/** The id of the key whose possession was proved, when one was. */
	readonly key?: string | undefined
	readonly expiresAt?: DateTime.Utc | undefined
	/** Whom the subject acts for (impersonation, delegation). */
	readonly actingFor?: SignedIn | undefined
	readonly claims: Claims
}

/**
 * How authenticating a credential fails.
 *
 * @since 0.1.0
 * @public
 */
export type AuthenticationError = Unauthenticated | AuthenticationUnavailable

/**
 * An identity provider: what every provider implements. `Claims` is the type
 * of the claims it delivers; `R`, what its `authenticate` needs (an
 * `HttpClient` for a provider that fetches a key set, say).
 *
 * @since 0.1.0
 * @public
 */
export interface Provider<Claims = unknown, R = never> {
	readonly authenticate: (
		credential: AnyCredential
	) => Effect.Effect<Authenticated<Claims>, AuthenticationError, R>
}

/**
 * The claims a provider delivers.
 *
 * @since 0.1.0
 * @public
 */
export type ClaimsOf<P> = P extends Provider<infer Claims, any> ? Claims : never

/**
 * What a provider's `authenticate` needs.
 *
 * @since 0.1.0
 * @public
 */
export type ServicesOf<P> = P extends Provider<any, infer R> ? R : never

/**
 * The `Authentication` service: the host's provider, in an Effect's environment.
 *
 * @since 0.1.0
 * @public
 */
export class Service extends Context.Service<Service, Provider>()("causalog/Authentication") {}

/**
 * A provider from its `authenticate` function.
 *
 * **Example** (Accepting one service key)
 *
 * ```ts
 * import { DateTime, Effect, Redacted } from "effect"
 * import { Authentication, Unauthenticated } from "causalog"
 *
 * const desks = Authentication.make((credential) =>
 *   credential._tag === "ServiceKey" && Redacted.value(credential.secret) === "s3cret"
 *     ? Effect.succeed({
 *         subject: { issuer: "desks", id: credential.id },
 *         method: "EXTERNAL",
 *         strength: "SINGLE",
 *         at: DateTime.makeUnsafe(0),
 *         claims: {},
 *       } as const)
 *     : Effect.fail(new Unauthenticated())
 * )
 *
 * Effect.runPromise(desks.authenticate(Authentication.Credential.serviceKey("desk-3", "s3cret"))).then(
 *   (authenticated) => console.log(authenticated.subject.id) // desk-3
 * )
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const make = <Claims = unknown, R = never>(
	authenticate: Provider<Claims, R>["authenticate"]
): Provider<Claims, R> => ({ authenticate })

/**
 * The {@link Service} with `provider`: a value, built by the host (nothing
 * read from the environment). What the provider's `authenticate` needs, the
 * layer needs.
 *
 * **Example** (Providing the host's provider)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Authentication } from "causalog"
 *
 * const AuthenticationLive = Authentication.layer(Authentication.test({ "token-mary": { subject: "mary" } }))
 *
 * const who = Authentication.authenticate(Authentication.Credential.bearer("token-mary")).pipe(
 *   Effect.map((authenticated) => authenticated.subject.id),
 *   Effect.provide(AuthenticationLive)
 * )
 *
 * Effect.runPromise(who).then(console.log) // mary
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const layer = <Claims, R = never>(provider: Provider<Claims, R>): Layer.Layer<Service, never, R> =>
	Layer.effect(
		Service,
		Effect.map(Effect.context<R>(), (services) =>
			make((credential) => Effect.provideContext(provider.authenticate(credential), services))
		)
	)

/**
 * Authenticates `credential` with the provider in the environment.
 *
 * **Example** (Telling a bad credential from an unreachable provider)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Authentication } from "causalog"
 *
 * const provider = Authentication.test({ "token-mary": { subject: "mary" }, "token-down": "unavailable" })
 *
 * const tagOf = (token: string) =>
 *   Authentication.authenticate(Authentication.Credential.bearer(token)).pipe(
 *     Effect.match({ onFailure: (error) => error._tag, onSuccess: (authenticated) => authenticated.subject.id }),
 *     Effect.provide(Authentication.layer(provider))
 *   )
 *
 * Effect.runPromise(Effect.all([tagOf("token-mary"), tagOf("token-down"), tagOf("forged")])).then(console.log)
 * // [ 'mary', 'AuthenticationUnavailable', 'Unauthenticated' ]
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const authenticate = (
	credential: AnyCredential
): Effect.Effect<Authenticated<unknown>, AuthenticationError, Service> =>
	Effect.flatMap(Service, (provider) => provider.authenticate(credential))

/**
 * The providers tried in order; the first that accepts the credential
 * answers. A provider that refuses it ({@link Unauthenticated}) passes it to
 * the next. When none accepts it, the answer is {@link AuthenticationUnavailable}
 * if any provider could not be reached (it might have accepted it), and
 * {@link Unauthenticated} otherwise. With no providers, every credential is
 * refused. Its claims are the union of its providers' claims, and it needs
 * what each of them needs.
 *
 * **Example** (Trying service keys first, then people)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Authentication } from "causalog"
 *
 * const desks = Authentication.test({ "desk-3:s3cret": { subject: { issuer: "desks", id: "desk-3" } } })
 * const people = Authentication.test({ "token-mary": { subject: "mary" } })
 * const provider = Authentication.oneOf(desks, people)
 *
 * Effect.runPromise(provider.authenticate(Authentication.Credential.bearer("token-mary"))).then((authenticated) =>
 *   console.log(authenticated.subject) // { issuer: 'test', id: 'mary' } (desks refused it, people accepted it)
 * )
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const oneOf = <const Providers extends ReadonlyArray<Provider<any, any>>>(
	...providers: Providers
): Provider<ClaimsOf<Providers[number]>, ServicesOf<Providers[number]>> =>
	make((credential) => {
		type Answer = Effect.Effect<
			Authenticated<ClaimsOf<Providers[number]>>,
			AuthenticationError,
			ServicesOf<Providers[number]>
		>
		const loop = (index: number, unavailable: boolean): Answer =>
			index >= providers.length
				? Effect.fail(unavailable ? new AuthenticationUnavailable() : new Unauthenticated())
				: providers[index]!.authenticate(credential).pipe(
						Effect.catchTag("Unauthenticated", () => loop(index + 1, unavailable)),
						Effect.catchTag("AuthenticationUnavailable", () => loop(index + 1, true))
					)
		return loop(0, false)
	})

// The test provider.

/**
 * What {@link test} answers for a secret: who it authenticates, every other field defaulted.
 *
 * @since 0.1.0
 * @public
 */
export interface TestIdentity extends Partial<Omit<Authenticated<unknown>, "subject" | "claims">> {
	/** The claims it delivers; none (`{}`) unless given. */
	readonly claims?: unknown
	/** The subject: an id (issuer `"test"`), or the issuer and the id. */
	readonly subject: string | SignedIn
}

/**
 * A row of {@link test}'s table: an identity, or `"unavailable"` for a provider that cannot be reached.
 *
 * @since 0.1.0
 * @public
 */
export type TestEntry = TestIdentity | "unavailable"

const epoch = DateTime.makeUnsafe(0)

/**
 * The claims {@link test}'s table delivers: each identity's (`{}` for one without), none for `"unavailable"`.
 *
 * @since 0.1.0
 * @public
 */
export type TestClaims<Table> = {
	readonly [Secret in keyof Table]: Table[Secret] extends "unavailable"
		? never
		: Table[Secret] extends { readonly claims: infer Claims }
			? Claims
			: {}
}[keyof Table]

/** The secret a credential presents: the token, the cookie's value, or the service key as `<id>:<secret>`. */
const secretOf = (credential: AnyCredential): string => {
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
 * the table does not hold is {@link Unauthenticated}. Its claims are the
 * union of the table's.
 *
 * **Example** (Authenticating against a table of test tokens)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Authentication } from "causalog"
 *
 * const provider = Authentication.test({
 *   "token-mary": { subject: "mary", claims: { email: "mary@example.com" } },
 *   "token-down": "unavailable",
 * })
 *
 * Effect.runPromise(provider.authenticate(Authentication.Credential.bearer("token-mary"))).then((authenticated) =>
 *   console.log(authenticated.claims, authenticated.strength) // { email: 'mary@example.com' } SINGLE
 * )
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const test = <Table extends { readonly [secret: string]: TestEntry }>(
	table: Table
): Provider<TestClaims<Table>> =>
	make((credential) => {
		const secret = secretOf(credential)
		const entry = Object.hasOwn(table, secret) ? table[secret] : undefined
		if (entry === undefined) return Effect.fail(new Unauthenticated())
		if (entry === "unavailable") return Effect.fail(new AuthenticationUnavailable())
		const { subject, ...rest } = entry
		// The table's own claims, or `{}`: what `TestClaims` names for this secret.
		return Effect.succeed({
			method: "EXTERNAL",
			strength: "SINGLE",
			at: epoch,
			claims: {},
			...rest,
			subject: typeof subject === "string" ? { issuer: "test", id: subject } : subject,
		} as Authenticated<TestClaims<Table>>)
	})

// To the actor.

/**
 * What {@link toActor} takes besides the authenticated value.
 *
 * @since 0.1.0
 * @public
 */
export interface ToActorOptions<Claims, App> {
	/**
	 * The actor's principal ids. By default the account is the subject's id, as
	 * the provider gives it (`account` is the default principal, DR-40); computed
	 * principal ids are not built yet.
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
 *
 * **Example** (Turning an accepted credential into an actor with the application's value)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Authentication } from "causalog"
 *
 * const provider = Authentication.test({ "token-mary": { subject: "mary", claims: { desk: "north" } } })
 *
 * const actor = provider.authenticate(Authentication.Credential.bearer("token-mary")).pipe(
 *   Effect.map((authenticated) => Authentication.toActor(authenticated, { app: (a) => ({ desk: a.claims.desk }) }))
 * )
 *
 * Effect.runPromise(actor).then((a) => console.log(a.kind, a.principals.account, a.app)) // PERSON mary { desk: 'north' }
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const toActor = <Claims, App = undefined>(
	authenticated: Authenticated<Claims>,
	options: ToActorOptions<Claims, App> = {}
): Actor.Person<App> =>
	Actor.make<App>({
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
