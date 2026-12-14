/**
 * The OIDC and bearer-token provider (I06, DR-27; `docs/architecture/authentication.md`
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
 * Until the keyed digest of subjects (I04, milestone 0.4) the subject is taken
 * as the token gives it: `{ issuer: iss, id: sub }`.
 *
 * `effect/jose` is marked unstable in Effect 4: this package follows the
 * workspace's `effect` (4.2.1).
 *
 * @example
 * ```ts
 * import { Oidc } from "@causalog/auth-oidc"
 * import { FetchHttpClient } from "effect/http"
 *
 * const AuthLive = Oidc.layer({
 *   issuer: "https://id.example.com/",
 *   audience: "https://api.example.com",
 *   jwks: "https://id.example.com/.well-known/jwks.json",
 * }).pipe(Layer.provide(FetchHttpClient.layer))
 * ```
 *
 * @module
 */
import { DateTime, Effect, Layer, Redacted, Schema as S } from "effect"
import type { Duration, Scope } from "effect"
import { SecureRandom, Signature } from "effect/crypto"
import type { HttpClient } from "effect/http"
import { Jwk, Jwks, Jwt } from "effect/jose"
import type { JoseError } from "effect/jose"
import { Authentication } from "causalog"

/** A key set given in place: a JWKS document (`{ keys: [...] }`), public keys only. */
export type KeySet = Jwks.KeySet

/** How the remote key set is fetched and cached (`effect/jose`'s `Jwks.RemoteOptions` without the URL). */
export type RemoteOptions = Omit<Jwks.RemoteOptions, "url">

/** The registered and OIDC claims the provider reads, besides the application's. */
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

/** What {@link bearer} and {@link layer} take. */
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

/** The default {@link Options.maxTokenLength}: 8 kB. */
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
		? new Authentication.AuthenticationUnavailable()
		: new Authentication.Unauthenticated()

const signatures = Signature.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto))

const provider = <Claims>(options: Options<Claims>, jwks: Jwks.Jwks["Service"]) =>
	Effect.gen(function* () {
		const signature = yield* Effect.provide(
			Effect.gen(function* () {
				return yield* Signature.Signature
			}),
			signatures
		)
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

		const verify = (token: Redacted.Redacted<string>) =>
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
				Effect.provideService(Jwks.Jwks, jwks),
				Effect.provideService(Signature.Signature, signature),
				Effect.mapError(refusal)
			)

		return Authentication.make((credential) =>
			credential._tag !== "Bearer" || Redacted.value(credential.token).length > maxTokenLength
				? Effect.fail(new Authentication.Unauthenticated())
				: verify(credential.token)
		)
	})

/**
 * A provider that accepts a bearer token (a JWT) signed by one of the
 * issuer's keys, for the issuer and audience given. Compose it with
 * `Authentication.oneOf`, or put it in the environment with {@link layer}.
 * A remote key set needs an `HttpClient` and lives as long as the scope; a
 * key set given in place needs neither.
 *
 * Every other credential (a cookie, a service key) is `Unauthenticated`, so
 * `oneOf` passes it on.
 */
export function bearer<Claims = {}>(
	options: Options<Claims> & { readonly jwks: KeySet }
): Effect.Effect<Authentication.Provider>
export function bearer<Claims = {}>(
	options: Options<Claims>
): Effect.Effect<Authentication.Provider, never, HttpClient.HttpClient | Scope.Scope>
export function bearer<Claims = {}>(
	options: Options<Claims>
): Effect.Effect<Authentication.Provider, never, HttpClient.HttpClient | Scope.Scope> {
	const jwks = options.jwks
	const keySet = isRemote(jwks)
		? Jwks.makeRemote({ ...options.remote, url: jwks.toString() })
		: Jwks.makeLocal(jwks)
	// Only options the host got wrong (a URL that is not one, a negative
	// cooldown) fail here: a programming error, not a request's.
	return Effect.flatMap(Effect.orDie(keySet), (set) => provider(options, set))
}

/**
 * The `Authentication` service with {@link bearer}'s provider. A remote key
 * set needs an `HttpClient` (`FetchHttpClient.layer`).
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
	return Layer.effect(Authentication.Service, bearer(options))
}

// Presets.

/** What {@link betterAuth} takes. */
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
 * ```ts
 * Oidc.layer(Oidc.betterAuth({ baseURL: "https://app.example.com" }))
 * ```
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

