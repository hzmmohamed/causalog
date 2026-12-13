// I03: `Api.withAuthentication` builds each request's `Actor` from the
// `Authentication` port; a bad credential and an unreachable provider are
// `Unauthenticated` and `AuthenticationUnavailable`, distinct, over RPC and
// over plain HTTP (401 and 503).
import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { FetchHttpClient } from "effect/http"
import { RpcClient, RpcSerialization } from "effect/rpc"
import { Authentication } from "causalog"
import { Memory } from "causalog/memory"

import { Api, Http } from "../index.js"
import { JoinLibrary, library, libraryRegistry, Titles } from "./fixture.js"

const provider = Authentication.test({
	"token-mary": { subject: "Mary" },
	"token-down": "unavailable",
})

/** The member's name is the subject's id. */
const asMember = (authenticated: Authentication.Authenticated<unknown>) =>
	Authentication.toActor(authenticated, { app: (a) => ({ name: a.subject.id }) })

const exposed = Api.make(library, { expose: { commands: [JoinLibrary], queries: [Titles] } })
const LibraryApi = Api.withAuthentication(exposed, { actor: asMember })
const OpenApi = Api.withAuthentication(exposed, { actor: asMember, anonymous: true })

const services = Layer.mergeAll(Memory.layer(libraryRegistry), Authentication.layer(provider))

const bearer = (token: string) => ({ authorization: `Bearer ${token}` })

/** An RPC client of `api` over the `fetch` that serves it, sending `headers` with every call. */
const rpcClient = (api: typeof LibraryApi) =>
	Effect.gen(function* () {
		const web = Api.toWebHandler(api, services)
		yield* Effect.addFinalizer(() => Effect.promise(web.dispose))
		const viaHandler = ((input: RequestInfo | URL, init?: RequestInit) =>
			web.fetch(new Request(input, init))) as typeof globalThis.fetch
		const client = yield* RpcClient.make(api.group).pipe(
			Effect.provide(
				RpcClient.layerProtocolHttp({ url: "http://library.test/rpc" }).pipe(
					Layer.provide([FetchHttpClient.layer, RpcSerialization.layerNdjson])
				)
			)
		)
		return {
			join: (headers: Record<string, string>) =>
				client
					.JoinLibrary({})
					.pipe(RpcClient.withHeaders(headers), Effect.provideService(FetchHttpClient.Fetch, viaHandler)),
			titles: (headers: Record<string, string>) =>
				client
					.Titles({})
					.pipe(RpcClient.withHeaders(headers), Effect.provideService(FetchHttpClient.Fetch, viaHandler)),
		}
	})

describe("Api.withAuthentication (I03)", () => {
	it.effect("over RPC: runs as the provider's subject; refuses a bad credential and an unreachable provider apart", () =>
		Effect.gen(function* () {
			const client = yield* rpcClient(LibraryApi)
			const joined = yield* client.join(bearer("token-mary"))
			expect(joined.reply).toEqual({ name: "Mary" })

			const bad = yield* Effect.flip(client.join(bearer("token-eve")))
			const none = yield* Effect.flip(client.join({}))
			const down = yield* Effect.flip(client.join(bearer("token-down")))
			expect(bad._tag).toBe("Unauthenticated")
			expect(none._tag).toBe("Unauthenticated")
			expect(down._tag).toBe("AuthenticationUnavailable")
			expect((yield* Effect.flip(client.titles(bearer("token-down"))))._tag).toBe("AuthenticationUnavailable")
			expect((yield* client.titles(bearer("token-mary"))).value).toEqual([])
		}).pipe(Effect.scoped)
	)

	it.effect("over RPC: with `anonymous`, a request without a credential runs as the anonymous actor", () =>
		Effect.gen(function* () {
			const client = yield* rpcClient(OpenApi)
			expect((yield* client.join({})).reply).toEqual({ name: "anonymous" })
			expect((yield* Effect.flip(client.join(bearer("token-eve"))))._tag).toBe("Unauthenticated")
		}).pipe(Effect.scoped)
	)

	it.effect("over HTTP: 401 for a bad credential, 503 for an unreachable provider", () =>
		Effect.gen(function* () {
			const web = Http.toWebHandler(LibraryApi, services)
			yield* Effect.addFinalizer(() => Effect.promise(web.dispose))
			const post = (path: string, headers: Record<string, string>) =>
				Effect.promise(async () => {
					const response = await web.fetch(
						new Request(`http://library.test${path}`, {
							method: "POST",
							headers: { "content-type": "application/json", ...headers },
							body: "{}",
						})
					)
					return { status: response.status, body: (await response.json()) as any }
				})

			const joined = yield* post("/commands/JoinLibrary", bearer("token-mary"))
			expect(joined.status).toBe(200)
			expect(joined.body.reply).toEqual({ name: "Mary" })

			const bad = yield* post("/commands/JoinLibrary", bearer("token-eve"))
			expect(bad).toEqual({ status: 401, body: { _tag: "Unauthenticated" } })
			const down = yield* post("/commands/JoinLibrary", bearer("token-down"))
			expect(down).toEqual({ status: 503, body: { _tag: "AuthenticationUnavailable" } })
			const query = yield* post("/queries/Titles", {})
			expect(query).toEqual({ status: 401, body: { _tag: "Unauthenticated" } })
		}).pipe(Effect.scoped)
	)
})
