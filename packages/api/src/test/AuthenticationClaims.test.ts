/**
 * #538 (API G6g): `Api.withAuthentication` takes the provider as a value (`provider`), so the Api needs no
 * `Authentication` layer, and the provider's claims reach `actor` typed, with no cast (AU-6).
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { Authentication } from "causalog"
import { Memory } from "causalog/memory"

import { Api } from "../index.js"
import { JoinLibrary, library, libraryRegistry } from "./fixture.js"

const exposed = Api.make(library, { expose: { commands: [JoinLibrary], queries: [] } })

/** The status and body a `fetch` answers a `JoinLibrary` call with, sending `authorization`. */
const join = (web: { readonly fetch: (request: Request) => Promise<Response> }, authorization: string) =>
	Effect.promise(async () => {
		const response = await web.fetch(
			new Request("http://library.test/commands/JoinLibrary", {
				method: "POST",
				headers: { "content-type": "application/json", authorization },
				body: "{}",
			})
		)
		const text = await response.text()
		return { status: response.status, body: (text === "" ? undefined : JSON.parse(text)) as any }
	})

describe("#538: Api.withAuthentication's provider", () => {
	it.effect.fails("#538: Api.withAuthentication takes a provider, and its claims reach actor", () =>
		Effect.gen(function* () {
			// @ts-expect-error #538: not built yet
			const served = Api.withAuthentication(exposed, { provider: Authentication.test({ "token-mary": { subject: "Mary", claims: { email: "mary@library.test" } } }), actor: (a) => Authentication.toActor(a, { app: (x) => ({ name: x.claims.email }) }) })
			// No Authentication layer: the provider travels with the Api.
			// @ts-expect-error #538: not built yet
			const web = Api.toWebHandler(served, Memory.layer(libraryRegistry))

			const mary = yield* join(web, "Bearer token-mary")
			expect(mary.status).toBe(200)
			expect(mary.body.reply).toEqual({ name: "mary@library.test" })
			expect(yield* join(web, "Bearer token-eve")).toEqual({ status: 401, body: { _tag: "Unauthenticated" } })
			yield* Effect.promise(() => web.dispose())

			// @ts-expect-error #538: not built yet
			const composed = Api.withAuthentication(exposed, { provider: Authentication.oneOf(Authentication.test({ "token-ada": { subject: "Ada", claims: { email: "ada@library.test" } } }), Authentication.test({ "token-down": "unavailable" })), actor: (a) => Authentication.toActor(a, { app: (x) => ({ name: x.claims.email }) }) })
			// @ts-expect-error #538: not built yet
			const web2 = Api.toWebHandler(composed, Memory.layer(libraryRegistry))

			const ada = yield* join(web2, "Bearer token-ada")
			expect(ada.status).toBe(200)
			expect(ada.body.reply).toEqual({ name: "ada@library.test" })
			expect((yield* join(web2, "Bearer token-down")).status).toBe(503)
			yield* Effect.promise(() => web2.dispose())
		})
	)
})
