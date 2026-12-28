/** @effect-diagnostics floatingEffect:skip-file */
// Type tests for `Oidc.provider` (#538, AU-5): over a remote key set it is a provider whose `authenticate` needs an
// `HttpClient`; over keys given in place it needs nothing. Its claims are the claims schema's. Checked by
// `pnpm typecheck`.

import { Effect, Layer, Schema as S } from "effect"
import { expectTypeOf } from "vitest"
import { Authentication } from "causalog"

import { Oidc } from "../index.js"

import type { HttpClient } from "effect/http"
import type { Jwk } from "effect/jose"

declare const publicJwk: Jwk.PublicJwk

const options = { issuer: "https://id.example.test/", audience: "https://api.example.test" }
const Claims = S.Struct({ email: S.optional(S.String) })
type Claims = typeof Claims.Type

const remote = Oidc.provider({ ...options, jwks: "https://id.example.test/.well-known/jwks.json", claims: Claims })
const inPlace = Oidc.provider({ ...options, jwks: { keys: [publicJwk] }, claims: Claims })

expectTypeOf(remote).toEqualTypeOf<Authentication.Provider<Claims, HttpClient.HttpClient>>()
expectTypeOf(inPlace).toEqualTypeOf<Authentication.Provider<Claims>>()
expectTypeOf(remote.authenticate).returns.toEqualTypeOf<
	Effect.Effect<Authentication.Authenticated<Claims>, Authentication.AuthenticationError, HttpClient.HttpClient>
>()
expectTypeOf(inPlace.authenticate).returns.toEqualTypeOf<
	Effect.Effect<Authentication.Authenticated<Claims>, Authentication.AuthenticationError>
>()

// Without a claims schema, no claims.
expectTypeOf(Oidc.provider({ ...options, jwks: { keys: [publicJwk] } })).toEqualTypeOf<Authentication.Provider<{}>>()

// A value: no effect builds it, so it is not an Effect.
Effect.gen(function* () {
	// @ts-expect-error -- a provider is not yielded
	yield* remote
})

// Its layer needs what its `authenticate` needs.
expectTypeOf(Authentication.layer(remote)).toEqualTypeOf<Layer.Layer<Authentication.Service, never, HttpClient.HttpClient>>()
expectTypeOf(Authentication.layer(inPlace)).toEqualTypeOf<Layer.Layer<Authentication.Service>>()
expectTypeOf(Oidc.layer({ ...options, jwks: { keys: [publicJwk] } })).toEqualTypeOf<Layer.Layer<Authentication.Service>>()

// Composed with `oneOf`: the union of the claims, and what each needs.
const both = Authentication.oneOf(remote, Authentication.test({ "token-svc": { subject: "svc" } }))
expectTypeOf(both).toEqualTypeOf<Authentication.Provider<Claims | {}, HttpClient.HttpClient>>()
