/**
 * The OIDC and bearer-token provider (DR-27; `docs/architecture/authentication.md`
 * §9.2): any issuer with a key set (JWKS) works behind causalog's
 * `Authentication` port. A request's bearer token is a JWT; it is verified
 * against the issuer's key set, its `iss`, `aud`, `exp` and `nbf` are checked,
 * and its claims become `Authenticated`, typed by a claims schema.
 *
 * - A bad token (malformed, too long, expired, not yet valid, another issuer
 *   or audience, a key the set does not hold, a bad signature, claims the
 *   schema refuses) is `Unauthenticated`.
 * - A key set that cannot be fetched is `AuthenticationUnavailable`: the
 *   token was not judged ("a key-fetch failure is a 5xx, never a 401").
 *
 * A remote key set is fetched with `effect/http`'s client and cached
 * (`effect/jose`'s `Jwks.makeRemote`): concurrent requests share one fetch, an
 * unknown key id fetches the set again (a rotated key), at most once per
 * cooldown. Nothing is read from the environment: the host passes every value.
 *
 * Until the keyed digest of subjects (milestone 0.4) the subject is taken
 * as the token gives it: `{ issuer: iss, id: sub }`.
 *
 * `effect/jose` is marked unstable in Effect 4: this package follows the
 * workspace's `effect` (4.2.1).
 *
 * `Oidc.provider(options)` is the provider, a value; `Oidc.layer(options)` the
 * `Authentication` service with it.
 *
 * **Example** (Serving the Api to the issuer's signed-in users)
 *
 * ```ts
 * import { Layer } from "effect"
 * import { FetchHttpClient } from "effect/http"
 * import { Memory } from "causalog/memory"
 * import { Api } from "@causalog/api"
 * import { Oidc } from "@causalog/auth-oidc"
 * import { Library, commands, library, queries } from "./library.js"
 *
 * const LibraryApi = Api.make(Library, { expose: { commands, queries } })
 *
 * // Each request runs as the subject of its bearer token; a request without a valid one answers 401.
 * const served = Api.withAuthentication(LibraryApi, {
 *   provider: Oidc.provider({
 *     issuer: "https://id.example.com/",
 *     audience: "https://api.example.com",
 *     jwks: "https://id.example.com/.well-known/jwks.json",
 *   }),
 * })
 *
 * // The key set is fetched with `FetchHttpClient`; the events are kept in memory.
 * export const handler = Api.toWebHandler(served, Layer.mergeAll(Memory.layer(library), FetchHttpClient.layer))
 * ```
 *
 * @since 0.1.0
 * @experimental
 * @module
 */
import { DateTime, Deferred, Effect, Layer, Redacted, Schema as S, Scope } from "effect"
import type { Duration } from "effect"
import { SecureRandom, Signature } from "effect/crypto"
import type { HttpClient } from "effect/http"
import { Jwk, Jwks, Jwt } from "effect/jose"
import type { JoseError } from "effect/jose"
import { Authentication, AuthenticationUnavailable, Unauthenticated } from "causalog"

/**
 * A key set given in place: a JWKS document (`{ keys: [...] }`), public keys only.
 *
 * @since 0.1.0
 * @experimental
 */
export type KeySet = Jwks.KeySet

/**
 * How the remote key set is fetched and cached (`effect/jose`'s `Jwks.RemoteOptions` without the URL).
 *
 * @since 0.1.0
 * @experimental
 */
export type RemoteOptions = Omit<Jwks.RemoteOptions, "url">

/**
 * The registered and OIDC claims the provider reads, besides the application's.
 *
 * @since 0.1.0
 * @experimental
 */
export interface TokenClaims {
	readonly iss: string
	readonly sub: string
	readonly exp: number
	readonly iat?: number | undefined
	/** When the sign-in ceremony happened (OIDC). */
	readonly auth_time?: number | undefined
	/** The provider's session id (OIDC front- and back-channel logout). */
	readonly sid?: string | undefined
	/** How the subject signed in (RFC 8176): `pwd`, `otp`, `mfa`, `hwk`, … */
	readonly amr?: ReadonlyArray<string> | undefined
}

/**
 * What {@link provider} and {@link layer} take.
 *
 * @since 0.1.0
 * @experimental
 */
export interface Options<Claims = {}> {
	/** The issuer, as the tokens' `iss` names it (several when the provider has more than one). */
	readonly issuer: string | ReadonlyArray<string>
	/** The audience this service is: a token's `aud` must name one of them. */
	readonly audience: string | ReadonlyArray<string>
	/**
	 * The issuer's key set: its URL (fetched, cached, refreshed for a key id it
	 * does not hold), or the keys themselves.
	 */
	readonly jwks: string | URL | KeySet
	/**
	 * The schema of the claims `Authenticated` carries (verified addresses,
	 * groups), decoded from the token's payload; a payload it refuses is
	 * `Unauthenticated`. By default no claims are kept (`{}`).
	 */
	readonly claims?: S.Decoder<Claims> | undefined
	/** The signature algorithms a token may use; by default every asymmetric one `effect/jose` knows. */
	readonly algorithms?: ReadonlyArray<Jwk.AsymmetricAlgorithm> | undefined
	/** How far the clocks may differ when `exp` and `nbf` are checked; default none. */
	readonly clockTolerance?: Duration.Input | undefined
	/** The longest token accepted, in characters, checked before anything else; default 8192 (8 kB). */
	readonly maxTokenLength?: number | undefined
	/** How the remote key set is fetched and cached (time to live, cooldown, timeout, size limits). */
	readonly remote?: RemoteOptions | undefined
	/**
	 * The strength of a sign-in, from the token's claims. By default from `amr`:
	 * `hwk` is `HARDWARE`, `mfa` is `MULTI`, anything else `SINGLE`.
	 */
	readonly strength?: ((claims: TokenClaims) => Authentication.Authenticated["strength"]) | undefined
}

/**
 * The default {@link Options.maxTokenLength}: 8 kB.
 *
 * @since 0.1.0
 * @experimental
 */
export const defaultMaxTokenLength = 8192

const allAlgorithms: ReadonlyArray<Jwk.AsymmetricAlgorithm> = Jwk.AsymmetricAlgorithm.literals

const Registered = S.Struct({
	iss: S.String,
	sub: S.String,
	exp: S.Finite,
	iat: S.optional(S.Finite),
	auth_time: S.optional(S.Finite),
	sid: S.optional(S.String),
	amr: S.optional(S.Array(S.String)),
})

const Payload = S.Record(S.String, S.Unknown)

const noClaims: S.Decoder<{}> = S.Struct({})

const defaultStrength = (claims: TokenClaims): Authentication.Authenticated["strength"] =>
	claims.amr?.includes("hwk") ? "HARDWARE" : claims.amr?.includes("mfa") ? "MULTI" : "SINGLE"

const seconds = (value: number): DateTime.Utc => DateTime.makeUnsafe(value * 1000)

const isRemote = (jwks: Options<unknown>["jwks"]): jwks is string | URL => typeof jwks === "string" || jwks instanceof URL

/** Every failure but an unreachable key set is the credential's fault. */
const refusal = (error: JoseError.JoseError | S.SchemaError): Authentication.AuthenticationError =>
	error._tag === "JoseError" && error.reason._tag === "KeySetUnavailable"
		? new AuthenticationUnavailable()
		: new Unauthenticated()

const signatures = Signature.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto))

/** The key set and the signature service a provider verifies with, built once. */
interface Verifier {
	readonly jwks: Jwks.Jwks["Service"]
	readonly signature: Signature.Signature["Service"]
}

/**
 * `build` run at most once, the first time the result is read, however many
 * fibers read it: every reader gets the first run's result, and what `build`
 * needs comes from the first reader.
 */
const once = <A, R>(build: Effect.Effect<A, never, R>): Effect.Effect<A, never, R> => {
	let started: Deferred.Deferred<A> | undefined
	return Effect.suspend(() => {
		if (started !== undefined) return Deferred.await(started)
		const deferred = Deferred.makeUnsafe<A>()
		started = deferred
		// Uninterruptible, so a reader interrupted while building does not leave the others waiting.
		return Effect.uninterruptible(
			Effect.flatMap(Effect.exit(build), (exit) => Effect.andThen(Deferred.done(deferred, exit), exit))
		)
	})
}

/**
 * A provider that accepts a bearer token (a JWT) signed by one of the
 * issuer's keys, for the issuer and audience given: a value, built with no
 * effect. Compose it with `Authentication.oneOf`, give it to
 * `Api.withAuthentication`'s `provider`, or put it in the environment with
 * `Authentication.layer` ({@link layer}).
 *
 * A remote key set is built by the first `authenticate`, with the `HttpClient`
 * that call is given: every later fetch of the set (a refresh, a rotated key)
 * goes through that first client, not the later calls'. The set lives as long
 * as the provider, cached and refreshed as `remote` says. So the provider's
 * `authenticate` needs an `HttpClient`. A key set given in place needs nothing.
 *
 * Every other credential (a cookie, a service key) is `Unauthenticated`, so
 * `oneOf` passes it on.
 *
 * **Example** (Verifying a bearer token and reading its claims)
 *
 * ```ts
 * import { Effect, Schema } from "effect"
 * import { Authentication } from "causalog"
 * import { Oidc } from "@causalog/auth-oidc"
 *
 * // Tokens the issuer signed for this audience, checked against the key set it publishes.
 * export const provider = Oidc.provider({
 *   issuer: "https://id.example.com/",
 *   audience: "https://api.example.com",
 *   jwks: "https://id.example.com/.well-known/jwks.json",
 *   claims: Schema.Struct({ email: Schema.optional(Schema.String) }),
 * })
 *
 * // Who a token names, or `Unauthenticated`; it needs an `HttpClient` to fetch the key set (`FetchHttpClient.layer`).
 * export const whoIs = (token: string) =>
 *   provider.authenticate(Authentication.Credential.bearer(token)).pipe(
 *     Effect.map(({ subject, claims }) => `${subject.id} <${claims.email ?? "no email"}>`)
 *   )
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export function provider<Claims = {}>(
	options: Options<Claims> & { readonly jwks: KeySet }
): Authentication.Provider<Claims>
export function provider<Claims = {}>(
	options: Options<Claims>
): Authentication.Provider<Claims, HttpClient.HttpClient>
export function provider<Claims = {}>(options: Options<Claims>): Authentication.Provider<Claims, HttpClient.HttpClient> {
	const jwks = options.jwks
	const claimsSchema = (options.claims ?? noClaims) as S.Decoder<Claims>
	const maxTokenLength = options.maxTokenLength ?? defaultMaxTokenLength
	const strength = options.strength ?? defaultStrength
	const verifyOptions: Jwt.VerifyWithKeySetOptions = {
		issuer: options.issuer,
		audience: options.audience,
		algorithms: options.algorithms ?? allAlgorithms,
		requiredClaims: ["iss", "sub", "aud", "exp"],
		...(options.clockTolerance === undefined ? {} : { clockTolerance: options.clockTolerance }),
	}

	// The remote set lives as long as the provider: its scope is never closed.
	const keySet: Effect.Effect<Jwks.Jwks["Service"], JoseError.JoseError, HttpClient.HttpClient> = isRemote(jwks)
		? Effect.provideService(
				Jwks.makeRemote({ ...options.remote, url: jwks.toString() }),
				Scope.Scope,
				Scope.makeUnsafe()
			)
		: Jwks.makeLocal(jwks)
	// Only options the host got wrong (a URL that is not one, a negative
	// cooldown) fail here: a programming error, not a request's.
	const verifier: Effect.Effect<Verifier, never, HttpClient.HttpClient> = once(
		Effect.all({
			jwks: Effect.orDie(keySet),
			signature: Effect.provide(Effect.service(Signature.Signature), signatures),
		})
	)

	const verify = (token: Redacted.Redacted<string>) =>
		Effect.flatMap(verifier, ({ jwks: set, signature }) =>
			Effect.gen(function* () {
				const verified = yield* Jwt.verifyWithKeySet(Payload, token, verifyOptions)
				const registered = yield* S.decodeUnknownEffect(Registered)(verified.claims)
				const claims = yield* S.decodeUnknownEffect(claimsSchema)(verified.claims)
				const authenticated: Authentication.Authenticated<Claims> = {
					subject: { issuer: registered.iss, id: registered.sub },
					method: "EXTERNAL",
					strength: strength(registered),
					at: seconds(registered.auth_time ?? registered.iat ?? 0),
					...(registered.sid === undefined ? {} : { session: registered.sid }),
					expiresAt: seconds(registered.exp),
					claims,
				}
				return authenticated
			}).pipe(
				Effect.provideService(Jwks.Jwks, set),
				Effect.provideService(Signature.Signature, signature),
				Effect.mapError(refusal)
			)
		)

	return Authentication.make((credential) =>
		credential._tag !== "Bearer" || Redacted.value(credential.token).length > maxTokenLength
			? Effect.fail(new Unauthenticated())
			: verify(credential.token)
	)
}

/**
 * The `Authentication` service with {@link provider}'s provider:
 * `Authentication.layer(Oidc.provider(options))`. A remote key set needs an
 * `HttpClient` (`FetchHttpClient.layer`). The provider is made once, when
 * `layer` is called, so its key set lives as long as it does: every build of
 * the layer shares one set, built with the client of the first request.
 *
 * **Example** (The Authentication service over keys given in place)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Authentication } from "causalog"
 * import { Oidc } from "@causalog/auth-oidc"
 *
 * // The issuer's public keys given in place (a JWKS document, `{ keys: [...] }`): the layer needs no HttpClient.
 * export const AuthLive = (keys: Oidc.KeySet) =>
 *   Oidc.layer({ issuer: "https://id.example.com/", audience: "https://api.example.com", jwks: keys })
 *
 * // The subject a bearer token names, or `Unauthenticated` when the keys do not verify it.
 * // `AuthLive(keys)` provides the service.
 * export const subjectOf = (token: string) =>
 *   Authentication.authenticate(Authentication.Credential.bearer(token)).pipe(
 *     Effect.map((signedIn) => signedIn.subject.id)
 *   )
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export function layer<Claims = {}>(
	options: Options<Claims> & { readonly jwks: KeySet }
): Layer.Layer<Authentication.Service>
export function layer<Claims = {}>(
	options: Options<Claims>
): Layer.Layer<Authentication.Service, never, HttpClient.HttpClient>
export function layer<Claims = {}>(
	options: Options<Claims>
): Layer.Layer<Authentication.Service, never, HttpClient.HttpClient> {
	return Authentication.layer(provider(options))
}

// Presets.

/**
 * What {@link betterAuth} takes.
 *
 * @since 0.1.0
 * @experimental
 */
export interface BetterAuthOptions<Claims = {}>
	extends Omit<Options<Claims>, "issuer" | "audience" | "jwks"> {
	/** better-auth's `baseURL`: its JWT plugin's default issuer and audience. */
	readonly baseURL: string
	/** better-auth's `basePath`; default `/api/auth`. */
	readonly basePath?: string | undefined
	/** The issuer, when the JWT plugin's `jwt.issuer` sets one; default `baseURL`. */
	readonly issuer?: string | ReadonlyArray<string> | undefined
	/** The audience, when the JWT plugin's `jwt.audience` sets one; default `baseURL`. */
	readonly audience?: string | ReadonlyArray<string> | undefined
}

/**
 * The options for better-auth's JWT plugin: tokens from its `/token`
 * endpoint (or its `set-auth-jwt` header), verified against its
 * `${basePath}/jwks` key set; issuer and audience `baseURL` unless the plugin
 * sets them. Its default algorithm is EdDSA, which `effect/jose` verifies.
 *
 * **Example** (Verifying better-auth's tokens)
 *
 * ```ts
 * import { Layer } from "effect"
 * import { FetchHttpClient } from "effect/http"
 * import { Oidc } from "@causalog/auth-oidc"
 *
 * // better-auth at app.example.com: issuer and audience its baseURL, its key set at /api/auth/jwks.
 * export const options = Oidc.betterAuth({ baseURL: "https://app.example.com" })
 *
 * // The key set is fetched with `FetchHttpClient`.
 * export const AuthLive = Oidc.layer(options).pipe(Layer.provide(FetchHttpClient.layer))
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const betterAuth = <Claims = {}>(options: BetterAuthOptions<Claims>): Options<Claims> => {
	const { baseURL, basePath, issuer, audience, ...rest } = options
	const base = baseURL.replace(/\/+$/, "")
	const path = (basePath ?? "/api/auth").replace(/\/+$/, "")
	return {
		...rest,
		issuer: issuer ?? baseURL,
		audience: audience ?? baseURL,
		jwks: `${base}${path}/jwks`,
	}
}

