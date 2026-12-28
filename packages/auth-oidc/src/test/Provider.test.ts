/**
 * #538 (API G6g): `Oidc.provider(options)` is a provider as a value, not an Effect that builds one: built with no
 * `yield*` and no `HttpClient`, its remote key set fetched on the first `authenticate`, with that call's client
 * (AU-5). Values compose with `Authentication.oneOf` and become a layer with `Authentication.layer`; `Oidc.layer`
 * still verifies tokens and decodes their claims.
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer, Option, Redacted, Schema as S } from "effect"
import { HttpClient } from "effect/http"
import { Authentication } from "causalog"

import { Oidc } from "../index.js"
import { audience, claimsFor, endpoint, issuer, jwksUrl, keySetClient, makeKey } from "./fixture.js"

/** A credential a request presents. */
type Credential = Authentication.BearerCredential | Authentication.CookieCredential | Authentication.ServiceKeyCredential

/** A provider over a remote key set: `authenticate` needs an `HttpClient`. */
type Remote<Claims> = {
	readonly authenticate: (
		credential: Credential
	) => Effect.Effect<Authentication.Authenticated<Claims>, Authentication.AuthenticationError, HttpClient.HttpClient>
}

const bearer = (token: string): Credential => ({ _tag: "Bearer", token: Redacted.make(token) })
const cookie = (value: string): Credential => ({ _tag: "Cookie", value: Redacted.make(value) })

const tagOf = <A, E extends { readonly _tag: string }, R>(effect: Effect.Effect<A, E, R>) =>
	Effect.map(Effect.flip(effect), (error) => error._tag)

describe("#538: Oidc.provider", () => {
	it.effect.fails("#538: Oidc.provider is a value whose remote key set is fetched on first use", () =>
		Effect.gen(function* () {
			const k1 = yield* makeKey("k1")
			const served = endpoint([k1.publicJwk])

			// @ts-expect-error #538: not built yet
			const p: Remote<{ readonly email?: string | undefined }> = Oidc.provider({ issuer, audience, jwks: jwksUrl, claims: S.Struct({ email: S.optional(S.String) }) })
			expect(Effect.isEffect(p)).toBe(false)
			expect(typeof p.authenticate).toBe("function")
			expect(served.fetches).toBe(0)

			const maryToken = yield* k1.sign(yield* claimsFor("mary", { email: "mary@id.test" }))
			const mary = yield* p.authenticate(bearer(maryToken)).pipe(Effect.provideService(HttpClient.HttpClient, keySetClient(served)))
			expect(mary.subject.id).toBe("mary")
			expect(mary.claims).toEqual({ email: "mary@id.test" })
			expect(served.fetches).toBe(1)

			const linToken = yield* k1.sign(yield* claimsFor("lin"))
			const lin = yield* p.authenticate(bearer(linToken)).pipe(Effect.provideService(HttpClient.HttpClient, keySetClient(served)))
			expect(lin.subject.id).toBe("lin")
			expect(served.fetches).toBe(1)

			const keys = Object.keys(Oidc)
			expect(keys).toEqual(expect.arrayContaining(["provider", "layer", "betterAuth"]))
			expect(keys).not.toContain("bearer")
		})
	)

	it.effect.fails("#538: providers compose as values with Authentication.oneOf", () =>
		Effect.gen(function* () {
			const k = yield* makeKey("k-ed", "EdDSA")

			// @ts-expect-error #538: not built yet
			const both: Authentication.Provider = Authentication.oneOf(Oidc.provider({ issuer, audience, jwks: { keys: [k.publicJwk] }, claims: S.Struct({ groups: S.Array(S.String) }) }), Authentication.test({ "token-svc": { subject: "svc" } }))

			const maryToken = yield* k.sign(yield* claimsFor("mary", { groups: ["staff"] }))
			const mary = yield* both.authenticate(bearer(maryToken))
			expect(mary.subject.id).toBe("mary")
			expect(mary.claims).toEqual({ groups: ["staff"] })
			expect((yield* both.authenticate(bearer("token-svc"))).subject.id).toBe("svc")
			expect(yield* tagOf(both.authenticate(cookie(maryToken)))).toBe("Unauthenticated")

			const linToken = yield* k.sign(yield* claimsFor("lin", { groups: ["ops"] }))
			const credential = Option.getOrThrow(Authentication.credentialOf({ authorization: `Bearer ${linToken}` }))
			const lin = yield* Authentication.authenticate(credential).pipe(Effect.provide(Authentication.layer(both)))
			expect(lin.subject.id).toBe("lin")
		})
	)

	it.effect.fails("#538: Oidc.provider refuses a token it cannot verify, and answers 503 when the key set is unreachable", () =>
		Effect.gen(function* () {
			const k1 = yield* makeKey("k1")
			const stranger = yield* makeKey("k-unknown")
			const served = endpoint([k1.publicJwk])
			const options = { issuer, audience, jwks: jwksUrl, claims: S.Struct({ email: S.optional(S.String) }) }

			// @ts-expect-error #538: not built yet
			const p: Remote<{ readonly email?: string | undefined }> = Oidc.provider(options)
			const authenticate = (token: string) =>
				p.authenticate(bearer(token)).pipe(Effect.provideService(HttpClient.HttpClient, keySetClient(served)))

			const now = yield* claimsFor("mary")
			const refused = [
				yield* stranger.sign(now),
				yield* k1.sign({ ...now, iss: "https://other.example.test/" }),
				yield* k1.sign({ ...now, aud: "https://other.example.test" }),
				yield* k1.sign({ ...now, exp: now.iat - 60 }),
				yield* k1.sign({ ...now, nbf: now.iat + 3600 }),
			]
			for (const token of refused) expect(yield* tagOf(authenticate(token))).toBe("Unauthenticated")

			// The refusals are not a provider that refuses everything.
			expect((yield* authenticate(yield* k1.sign(now))).subject.id).toBe("mary")

			const down = endpoint([k1.publicJwk])
			down.down = true
			// @ts-expect-error #538: not built yet
			const p2: Remote<{ readonly email?: string | undefined }> = Oidc.provider(options)
			const unreachable = p2.authenticate(bearer(yield* k1.sign(now))).pipe(Effect.provideService(HttpClient.HttpClient, keySetClient(down)))
			// The error Api.withAuthentication answers as 503 (I06), not Unauthenticated.
			expect(yield* tagOf(unreachable)).toBe("AuthenticationUnavailable")
		})
	)

	it.effect("#538: Oidc.layer still verifies a token and decodes its claims", () =>
		Effect.gen(function* () {
			const k = yield* makeKey("k-ed", "EdDSA")
			const service: Layer.Layer<Authentication.Service> = Oidc.layer({
				issuer,
				audience,
				jwks: { keys: [k.publicJwk] },
				claims: S.Struct({ groups: S.Array(S.String) }),
			})
			const authenticate = (headers: Authentication.Headers, options?: Authentication.CredentialOptions) =>
				Authentication.authenticate(Option.getOrThrow(Authentication.credentialOf(headers, options))).pipe(
					Effect.provide(service)
				)

			const maryToken = yield* k.sign(yield* claimsFor("mary", { groups: ["staff"] }))
			const mary = yield* authenticate({ authorization: `Bearer ${maryToken}` })
			expect(mary.subject).toEqual({ issuer, id: "mary" })
			expect(mary.claims).toEqual({ groups: ["staff"] })

			const linToken = yield* k.sign(yield* claimsFor("lin", { groups: ["ops", "staff"] }))
			expect((yield* authenticate({ authorization: `Bearer ${linToken}` })).claims).toEqual({ groups: ["ops", "staff"] })

			const notAList = yield* k.sign(yield* claimsFor("mary", { groups: "staff" }))
			expect(yield* tagOf(authenticate({ authorization: `Bearer ${notAList}` }))).toBe("Unauthenticated")
			expect(yield* tagOf(authenticate({ cookie: `sid=${maryToken}` }, { cookie: "sid" }))).toBe("Unauthenticated")
		})
	)
})
