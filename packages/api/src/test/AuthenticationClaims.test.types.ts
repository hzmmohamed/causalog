/** @effect-diagnostics floatingEffect:skip-file */
// Type tests for `Api.withAuthentication`'s provider (#538, AU-6): `actor` is given `Authenticated<Claims>` of the
// provider given, with no cast, and the Api then needs what the provider needs, not the `Authentication` service.
// Without a provider, the claims are `unknown` and the Api needs the service. Checked by `pnpm typecheck`.

import { Effect } from "effect"
import { expectTypeOf } from "vitest"
import { Authentication } from "causalog"

import { Api } from "../index.js"
import { JoinLibrary, library } from "./fixture.js"

import type { HttpClient } from "effect/http"

const exposed = Api.make(library, { expose: { commands: [JoinLibrary], queries: [] } })

// The test provider's claims are its table's.
const mary = Authentication.test({ "token-mary": { subject: "Mary", claims: { email: "mary@library.test" } } })
expectTypeOf(mary).toEqualTypeOf<Authentication.Provider<{ email: string }>>()

const served = Api.withAuthentication(exposed, {
	provider: mary,
	actor: (authenticated) => {
		expectTypeOf(authenticated).toEqualTypeOf<Authentication.Authenticated<{ email: string }>>()
		return Authentication.toActor(authenticated, { app: (a) => ({ name: a.claims.email }) })
	},
})
// The provider travels with the Api: it needs no `Authentication` service.
expectTypeOf<Api.Services<typeof served>>().not.toEqualTypeOf<Authentication.Service>()
expectTypeOf<Extract<Api.Services<typeof served>, Authentication.Service>>().toEqualTypeOf<never>()

// `oneOf`'s claims are the union of its providers'; an "unavailable"-only table adds none.
const composed = Authentication.oneOf(mary, Authentication.test({ "token-down": "unavailable" }))
expectTypeOf(composed).toEqualTypeOf<Authentication.Provider<{ email: string }>>()
Api.withAuthentication(exposed, {
	provider: composed,
	actor: (authenticated) => Authentication.toActor(authenticated, { app: (a) => ({ name: a.claims.email }) }),
})

// A claim the provider does not deliver does not compile.
Api.withAuthentication(exposed, {
	provider: mary,
	// @ts-expect-error -- the provider's claims have no `groups`
	actor: (authenticated) => Authentication.toActor(authenticated, { app: (a) => ({ name: a.claims.groups }) }),
})

// A provider that needs a service: the Api needs it in its place.
declare const remote: Authentication.Provider<{ readonly sub: string }, HttpClient.HttpClient>
const overRemote = Api.withAuthentication(exposed, {
	provider: remote,
	actor: (authenticated) => Authentication.toActor(authenticated, { app: (a) => ({ name: a.claims.sub }) }),
})
expectTypeOf<Extract<Api.Services<typeof overRemote>, HttpClient.HttpClient>>().toEqualTypeOf<HttpClient.HttpClient>()

// Without a provider: the environment's, with `unknown` claims.
const fromEnvironment = Api.withAuthentication(exposed, {
	actor: (authenticated) => {
		expectTypeOf(authenticated).toEqualTypeOf<Authentication.Authenticated<unknown>>()
		return Authentication.toActor(authenticated, { app: (a) => ({ name: a.subject.id }) })
	},
})
expectTypeOf<Extract<Api.Services<typeof fromEnvironment>, Authentication.Service>>().toEqualTypeOf<Authentication.Service>()
void Effect.void
