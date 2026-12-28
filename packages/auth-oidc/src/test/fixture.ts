/**
 * A test issuer: key pairs generated in the test, tokens it signs, and an
 * `HttpClient` that serves its key set (or fails, while it is "down"). A
 * small model whose `WhoAmI` command replies with the actor running it.
 */
import { Clock, Effect, Layer, Redacted, Schema as S } from "effect"
import { SecureRandom, Signature } from "effect/crypto"
import { HttpClient, HttpClientResponse } from "effect/http"
import { Jwk, Jwt } from "effect/jose"
import { Actor, Model, Registry } from "causalog"

export const issuer = "https://id.example.test/"
export const audience = "https://api.example.test"
export const jwksUrl = "https://id.example.test/.well-known/jwks.json"

export const signatures = Signature.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto))

/** A key of the test issuer: its public JWK and a function that signs a payload with it. */
export interface TestKey {
	readonly publicJwk: Jwk.PublicJwk
	readonly sign: (claims: Record<string, unknown>) => Effect.Effect<string>
}

export const makeKey = (kid: string, algorithm: Jwk.AsymmetricAlgorithm = "ES256"): Effect.Effect<TestKey> =>
	Effect.gen(function* () {
		const pair = yield* Jwk.generateKeyPair({ algorithm, kid })
		const privateKey = yield* Jwk.importPrivate(pair.privateKey, algorithm)
		const sign = (claims: Record<string, unknown>) =>
			Jwt.sign(S.Record(S.String, S.Unknown), claims, privateKey, { kid }).pipe(
				Effect.map(Redacted.value),
				Effect.provide(signatures),
				Effect.orDie
			)
		return { publicJwk: pair.publicKey, sign }
	}).pipe(Effect.provide(signatures), Effect.orDie)

/** The registered claims of a token valid now for an hour, for `sub`. */
export const claimsFor = (sub: string, extra: Record<string, unknown> = {}) =>
	Effect.map(Clock.currentTimeMillis, (now) => {
		const seconds = Math.floor(now / 1000)
		return { iss: issuer, aud: audience, sub, iat: seconds, exp: seconds + 3600, ...extra }
	})

/** What the fake key-set endpoint serves, and how many times it was asked. */
export interface Endpoint {
	keys: ReadonlyArray<Jwk.PublicJwk>
	down: boolean
	fetches: number
}

export const endpoint = (keys: ReadonlyArray<Jwk.PublicJwk>): Endpoint => ({ keys, down: false, fetches: 0 })

/** An `HttpClient` that answers every request with the endpoint's key set, or a 500 while it is down. */
export const keySetClient = (served: Endpoint): HttpClient.HttpClient =>
	HttpClient.make((request) =>
		Effect.sync(() => {
			served.fetches++
			const response = served.down
				? new Response("down", { status: 500 })
				: new Response(JSON.stringify({ keys: served.keys }), {
						status: 200,
						headers: { "content-type": "application/json" },
					})
			return HttpClientResponse.fromWeb(request, response)
		})
	)

// The model.

export const registry = Registry.define({
	Test: {
		Signed: { payload: { account: S.String }, oneFactPer: [] },
	},
})

export class TestActor extends Actor.Service<TestActor>()("TestActor", {
	app: S.Struct({ issuer: S.String, email: S.UndefinedOr(S.String) }),
}) {}

const { Command } = Model.kit(registry)

/** Records and replies with the account (the subject's id) and the issuer of the actor running it. */
export const WhoAmI = Command.make("WhoAmI", {
	description: "Who runs this command.",
	offline: true,
	input: {},
	emits: ["Signed"],
	reply: S.Struct({ account: S.String, issuer: S.String, email: S.optional(S.String) }),
	handle: (_input, chain) =>
		Effect.map(Effect.service(TestActor), (actor) => {
			if (actor.kind === "ANONYMOUS") return { chain, reply: { account: "anonymous", issuer: "" } }
			const app = actor.app!
			const account = String(actor.principals.account)
			const reply = {
				account,
				issuer: app.issuer,
				...(app.email === undefined ? {} : { email: app.email }),
			}
			return { chain: chain.add("signed", { tag: "Signed", payload: { account }, backlinks: {} }), reply }
		}),
})

export const model = Model.make("Signing", { events: registry, commands: [WhoAmI], queries: [] })
