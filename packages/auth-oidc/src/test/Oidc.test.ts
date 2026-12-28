// I06: a bearer token from a test issuer runs a command as its subject (the
// Api in process, over HTTP); an expired token, another audience, an unknown
// key are `Unauthenticated`; a key set that cannot be fetched is
// `AuthenticationUnavailable`; a token signed by a rotated-in key verifies
// once the set is fetched again.
import { describe, expect, it } from "@effect/vitest"
import { Effect, Schema as S } from "effect"
import { HttpClient } from "effect/http"
import { TestClock } from "effect/testing"
import { Authentication } from "causalog"
import { Memory } from "causalog/memory"
import { Api } from "@causalog/api"


import { Oidc } from "../index.js"
import {
	audience,
	claimsFor,
	endpoint,
	issuer,
	jwksUrl,
	keySetClient,
	makeKey,
	model,
	registry,
	WhoAmI,
} from "./fixture.js"

import type { Endpoint } from "./fixture.js"

const Claims = S.Struct({ email: S.optional(S.String) })

const options = { issuer, audience, jwks: jwksUrl, claims: Claims }

/** `provider` with the client of the endpoint's key set given to each call. */
const servedBy = <Claims>(provider: Authentication.Provider<Claims, HttpClient.HttpClient>, served: Endpoint) => {
	const client = keySetClient(served)
	return Authentication.make((credential) =>
		provider.authenticate(credential).pipe(Effect.provideService(HttpClient.HttpClient, client))
	)
}

/** The provider over a remote key set the endpoint serves. */
const remote = (served: Endpoint, extra: Partial<Oidc.Options<typeof Claims.Type>> = {}) =>
	servedBy(Oidc.provider({ ...options, ...extra }), served)

const authenticate = <Claims>(provider: Authentication.Provider<Claims>, token: string) =>
	provider.authenticate(Authentication.Credential.bearer(token))

const failure = <Claims>(provider: Authentication.Provider<Claims>, token: string) =>
	Effect.map(Effect.flip(authenticate(provider, token)), (error) => error._tag)

/** The signing model's Api, authenticated by `provider`, whose claims reach the actor typed. */
const signingApi = (provider: Authentication.Provider<typeof Claims.Type>) =>
	Api.withAuthentication(Api.make(model, { expose: { commands: [WhoAmI], queries: [] } }), {
		provider,
		actor: (authenticated) =>
			Authentication.toActor(authenticated, {
				app: (a) => ({ issuer: a.subject.issuer, email: a.claims.email }),
			}),
	})

describe("Oidc.provider (I06)", () => {
	it.live("through the Api in process: a command runs as the token's subject; 401 for a bad token, 503 for a key set that cannot be fetched", () =>
		Effect.gen(function* () {
			const key = yield* makeKey("k1")
			const stranger = yield* makeKey("k-unknown")
			const served = endpoint([key.publicJwk])
			const provider = remote(served, { remote: { cooldown: 0 } })

			const web = Api.toWebHandler(signingApi(provider), Memory.layer(registry))
			yield* Effect.addFinalizer(() => Effect.promise(web.dispose))
			const whoAmI = (token: string) =>
				Effect.promise(async () => {
					const response = await web.fetch(
						new Request("http://signing.test/commands/WhoAmI", {
							method: "POST",
							headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
							body: "{}",
						})
					)
					return { status: response.status, body: (await response.json()) as any }
				})

			const mary = yield* whoAmI(yield* key.sign(yield* claimsFor("mary", { email: "mary@example.test" })))
			expect(mary.status).toBe(200)
			expect(mary.body.reply).toEqual({ account: "mary", issuer, email: "mary@example.test" })

			const unauthenticated = { status: 401, body: { _tag: "Unauthenticated" } }
			const expired = yield* key.sign(yield* claimsFor("mary", { exp: Math.floor(Date.now() / 1000) - 60 }))
			expect(yield* whoAmI(expired)).toEqual(unauthenticated)
			const elsewhere = yield* key.sign(yield* claimsFor("mary", { aud: "https://other.example.test" }))
			expect(yield* whoAmI(elsewhere)).toEqual(unauthenticated)
			expect(yield* whoAmI(yield* stranger.sign(yield* claimsFor("mary")))).toEqual(unauthenticated)

			const down = endpoint([key.publicJwk])
			down.down = true
			const unreachable = remote(down)
			const web503 = Api.toWebHandler(signingApi(unreachable), Memory.layer(registry))
			yield* Effect.addFinalizer(() => Effect.promise(web503.dispose))
			const response = yield* Effect.promise(() =>
				web503.fetch(
					new Request("http://signing.test/commands/WhoAmI", {
						method: "POST",
						headers: { "content-type": "application/json", authorization: `Bearer ${mary.status}` },
						body: "{}",
					})
				)
			)
			// A malformed token is refused before the key set is asked for.
			expect(response.status).toBe(401)
			const token = yield* key.sign(yield* claimsFor("mary"))
			const again = yield* Effect.promise(() =>
				web503.fetch(
					new Request("http://signing.test/commands/WhoAmI", {
						method: "POST",
						headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
						body: "{}",
					})
				)
			)
			expect({ status: again.status, body: yield* Effect.promise(() => again.json()) }).toEqual({
				status: 503,
				body: { _tag: "AuthenticationUnavailable" },
			})
		}).pipe(Effect.scoped)
	)

	it.effect("rotation: a token signed by a new key verifies once the set is fetched again (after the cooldown)", () =>
		Effect.gen(function* () {
			const old = yield* makeKey("k1")
			const rotated = yield* makeKey("k2")
			const served = endpoint([old.publicJwk])
			const provider = remote(served)

			expect((yield* authenticate(provider, yield* old.sign(yield* claimsFor("mary")))).subject).toEqual({
				issuer,
				id: "mary",
			})
			expect(served.fetches).toBe(1)

			served.keys = [old.publicJwk, rotated.publicJwk]
			const token = yield* rotated.sign(yield* claimsFor("mary"))
			// The set was fetched a moment ago: an unknown key does not fetch it again yet.
			expect(yield* failure(provider, token)).toBe("Unauthenticated")
			expect(served.fetches).toBe(1)

			yield* TestClock.adjust("31 seconds")
			const authenticated = yield* authenticate(provider, yield* rotated.sign(yield* claimsFor("mary")))
			expect(authenticated.subject.id).toBe("mary")
			expect(served.fetches).toBe(2)

			// The old key left the set: its tokens are refused once the set is fetched again.
			served.keys = [rotated.publicJwk]
			yield* TestClock.adjust("11 minutes")
			expect(yield* failure(provider, yield* old.sign(yield* claimsFor("mary")))).toBe("Unauthenticated")
			expect(served.fetches).toBe(3)
		}).pipe(Effect.scoped)
	)

	it.effect("the key set is cached and concurrent requests share one fetch; a failed fetch is AuthenticationUnavailable", () =>
		Effect.gen(function* () {
			const key = yield* makeKey("k1")
			const served = endpoint([key.publicJwk])
			const provider = remote(served)
			const tokens = yield* Effect.forEach(["a", "b", "c"], (sub) => Effect.flatMap(claimsFor(sub), key.sign))

			const subjects = yield* Effect.forEach(tokens, (token) => authenticate(provider, token), {
				concurrency: "unbounded",
			})
			expect(subjects.map((a) => a.subject.id)).toEqual(["a", "b", "c"])
			yield* authenticate(provider, tokens[0]!)
			expect(served.fetches).toBe(1)

			// Expired from the cache, the set cannot be fetched: the token is not judged.
			served.down = true
			yield* TestClock.adjust("11 minutes")
			const fresh = yield* key.sign(yield* claimsFor("a"))
			expect(yield* failure(provider, fresh)).toBe("AuthenticationUnavailable")
			// Back up, after the cooldown.
			served.down = false
			yield* TestClock.adjust("31 seconds")
			expect((yield* authenticate(provider, fresh)).subject.id).toBe("a")
		}).pipe(Effect.scoped)
	)

	it.effect("a key set given in place: issuer, not-before, the token-length limit, the claims schema, other credentials", () =>
		Effect.gen(function* () {
			const key = yield* makeKey("k1", "EdDSA")
			const provider = Oidc.provider({
				issuer,
				audience,
				jwks: { keys: [key.publicJwk] },
				claims: S.Struct({ groups: S.Array(S.String) }),
			})
			const sign = (sub: string, extra: Record<string, unknown> = {}) =>
				Effect.flatMap(claimsFor(sub, { groups: ["staff"], ...extra }), key.sign)

			const authenticated = yield* authenticate(
				provider,
				yield* sign("mary", { auth_time: 1000, sid: "session-1", amr: ["pwd", "mfa"] })
			)
			expect(authenticated.subject).toEqual({ issuer, id: "mary" })
			expect(authenticated.method).toBe("EXTERNAL")
			expect(authenticated.strength).toBe("MULTI")
			expect(authenticated.session).toBe("session-1")
			expect(authenticated.at.epochMilliseconds).toBe(1_000_000)
			expect(authenticated.expiresAt?.epochMilliseconds).toBe(3600 * 1000)
			expect(authenticated.claims).toEqual({ groups: ["staff"] })

			expect(yield* failure(provider, yield* sign("mary", { iss: "https://evil.example.test/" }))).toBe(
				"Unauthenticated"
			)
			expect(yield* failure(provider, yield* sign("mary", { nbf: 600 }))).toBe("Unauthenticated")
			expect(yield* failure(provider, yield* sign("mary", { groups: "staff" }))).toBe("Unauthenticated")
			const { sub: _sub, ...withoutSubject } = yield* claimsFor("mary", { groups: ["staff"] })
			expect(yield* failure(provider, yield* key.sign(withoutSubject))).toBe("Unauthenticated")
			expect(yield* failure(provider, yield* sign("mary", { padding: "x".repeat(9000) }))).toBe(
				"Unauthenticated"
			)
			expect(yield* failure(provider, "not.a.token")).toBe("Unauthenticated")
			const cookie = yield* Effect.flip(provider.authenticate(Authentication.Credential.cookie(yield* sign("mary"))))
			expect(cookie._tag).toBe("Unauthenticated")

			// `oneOf` passes what the token provider refuses to the next provider.
			const both = Authentication.oneOf(provider, Authentication.test({ "token-svc": { subject: "svc" } }))
			expect((yield* authenticate(both, "token-svc")).subject.id).toBe("svc")
		})
	)

	it.effect("better-auth: the JWT plugin's key set path, issuer and audience", () =>
		Effect.gen(function* () {
			const preset = Oidc.betterAuth({ baseURL: "https://app.example.test/" })
			expect(preset.jwks).toBe("https://app.example.test/api/auth/jwks")
			expect(preset.issuer).toBe("https://app.example.test/")
			expect(preset.audience).toBe("https://app.example.test/")
			expect(Oidc.betterAuth({ baseURL: "https://app.example.test", basePath: "/auth" }).jwks).toBe(
				"https://app.example.test/auth/jwks"
			)

			const key = yield* makeKey("better", "EdDSA")
			const served = endpoint([key.publicJwk])
			const provider = servedBy(Oidc.provider(Oidc.betterAuth({ baseURL: "https://app.example.test" })), served)
			const token = yield* Effect.flatMap(
				claimsFor("user-1", { iss: "https://app.example.test", aud: "https://app.example.test" }),
				key.sign
			)
			expect((yield* authenticate(provider, token)).subject).toEqual({
				issuer: "https://app.example.test",
				id: "user-1",
			})
		}).pipe(Effect.scoped)
	)

	it.effect("Oidc.layer provides the Authentication service", () =>
		Effect.gen(function* () {
			const key = yield* makeKey("k1")
			const token = yield* key.sign(yield* claimsFor("mary"))
			const authenticated = yield* Authentication.authenticate(Authentication.Credential.bearer(token)).pipe(
				Effect.provide(Oidc.layer({ issuer, audience, jwks: { keys: [key.publicJwk] } }))
			)
			expect(authenticated.subject.id).toBe("mary")
		})
	)
})
