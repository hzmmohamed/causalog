/**
 * The `Authentication` port (I03): the test provider's table, `oneOf`'s order
 * and its two distinct failures, credentials from headers, and the actor
 * built from what a provider accepted.
 */
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Option, Redacted } from "effect"

import * as Actor from "../Actor.js"
import * as Authentication from "../Authentication.js"

const table = Authentication.test({
	"token-mary": { subject: "mary" },
	"token-ops": { subject: { issuer: "https://idp.example", id: "ops-1" }, method: "PASSKEY", strength: "HARDWARE" },
	"token-down": "unavailable",
	"svc:s3cret": { subject: "service-a", method: "SERVICE_KEY" },
})

const tagOf = <A, E extends { readonly _tag: string }>(effect: Effect.Effect<A, E>) =>
	Effect.map(Effect.flip(effect), (error) => error._tag)

describe("Authentication.test", () => {
	it.effect("authenticates a secret the table holds, with defaults", () =>
		Effect.gen(function* () {
			const mary = yield* table.authenticate(Authentication.Credential.bearer("token-mary"))
			expect(mary.subject).toEqual({ issuer: "test", id: "mary" })
			expect(mary.method).toBe("EXTERNAL")
			expect(mary.strength).toBe("SINGLE")
			expect(mary.claims).toEqual({})
			const ops = yield* table.authenticate(Authentication.Credential.cookie("token-ops"))
			expect(ops.subject.issuer).toBe("https://idp.example")
			expect(ops.strength).toBe("HARDWARE")
			const service = yield* table.authenticate(Authentication.Credential.serviceKey("svc", "s3cret"))
			expect(service.subject.id).toBe("service-a")
		})
	)

	it.effect("refuses an unknown secret, and reports an unreachable provider apart", () =>
		Effect.gen(function* () {
			expect(yield* tagOf(table.authenticate(Authentication.Credential.bearer("token-eve")))).toBe("Unauthenticated")
			expect(yield* tagOf(table.authenticate(Authentication.Credential.bearer("token-down")))).toBe(
				"AuthenticationUnavailable"
			)
			// Inherited keys are not rows of the table.
			expect(yield* tagOf(table.authenticate(Authentication.Credential.bearer("constructor")))).toBe("Unauthenticated")
		})
	)

	it.effect("is the service a layer provides", () =>
		Effect.gen(function* () {
			const mary = yield* Authentication.authenticate(Authentication.Credential.bearer("token-mary"))
			expect(mary.subject.id).toBe("mary")
		}).pipe(Effect.provide(Authentication.layer(table)))
	)
})

describe("Authentication.oneOf", () => {
	const down = Authentication.test({ "token-mary": "unavailable", "token-bob": "unavailable" })
	const other = Authentication.test({ "token-bob": { subject: "bob" } })

	it.effect("answers with the first provider that accepts the credential", () =>
		Effect.gen(function* () {
			const provider = Authentication.oneOf(Authentication.test({}), table, other)
			expect((yield* provider.authenticate(Authentication.Credential.bearer("token-mary"))).subject.id).toBe("mary")
			expect((yield* provider.authenticate(Authentication.Credential.bearer("token-bob"))).subject.id).toBe("bob")
		})
	)

	it.effect("passes an unreachable provider by, and is unavailable only when nobody accepted", () =>
		Effect.gen(function* () {
			const provider = Authentication.oneOf(down, other)
			expect((yield* provider.authenticate(Authentication.Credential.bearer("token-bob"))).subject.id).toBe("bob")
			expect(yield* tagOf(provider.authenticate(Authentication.Credential.bearer("token-mary")))).toBe(
				"AuthenticationUnavailable"
			)
			expect(yield* tagOf(Authentication.oneOf(other).authenticate(Authentication.Credential.bearer("token-mary")))).toBe(
				"Unauthenticated"
			)
			expect(yield* tagOf(Authentication.oneOf().authenticate(Authentication.Credential.bearer("token-mary")))).toBe(
				"Unauthenticated"
			)
		})
	)
})

describe("Authentication.credentialOf", () => {
	it("reads a bearer token, a service key and a named cookie, in that order", () => {
		const options = { cookie: "sid", serviceKeyHeader: "X-Service-Key" }
		const bearer = Authentication.credentialOf({ authorization: "Bearer abc", cookie: "sid=xyz" }, options)
		expect(Option.map(bearer, (c) => c._tag)).toEqual(Option.some("Bearer"))
		const key = Authentication.credentialOf({ "x-service-key": "svc:s3cret" }, options)
		expect(Option.getOrThrow(key)).toMatchObject({ _tag: "ServiceKey", id: "svc" })
		const cookie = Option.getOrThrow(Authentication.credentialOf({ cookie: "a=1; sid=xyz%20y" }, options))
		expect(cookie._tag === "Cookie" && Redacted.value(cookie.value)).toBe("xyz y")
	})

	it("reads nothing it was not told to read", () => {
		expect(Option.isNone(Authentication.credentialOf({}))).toBe(true)
		expect(Option.isNone(Authentication.credentialOf({ cookie: "sid=xyz", "x-service-key": "a:b" }))).toBe(true)
		expect(Option.isNone(Authentication.credentialOf({ authorization: "Basic abc" }))).toBe(true)
	})
})

describe("Authentication.toActor", () => {
	it.effect("builds a person whose account is the subject, with how it authenticated", () =>
		Effect.gen(function* () {
			const at = DateTime.makeUnsafe("2026-12-13T10:00:00Z")
			const authenticated = yield* Authentication.test({
				t: {
					subject: "mary",
					method: "PASSKEY",
					strength: "HARDWARE",
					at,
					session: "s-1",
					key: "k-1",
					actingFor: { issuer: "test", id: "bob" },
				},
			}).authenticate(Authentication.Credential.bearer("t"))
			const actor = Authentication.toActor(authenticated)
			expect(Actor.isActor(actor)).toBe(true)
			expect(actor.kind).toBe("PERSON")
			expect(actor.principals).toEqual({ account: "mary" })
			expect(actor.authentication).toEqual({ method: "PASSKEY", strength: "HARDWARE", at: Option.some(at), session: "s-1", key: "k-1" })
			expect(actor.actingFor).toEqual({ account: "bob" })
			expect(Actor.atLeast(actor, "MULTI")).toBe(true)
			expect(Actor.isSystem(actor as never)).toBe(false)
		})
	)

	it.effect("takes the application's principals and attributes", () =>
		Effect.gen(function* () {
			const authenticated = yield* table.authenticate(Authentication.Credential.bearer("token-mary"))
			const actor = Authentication.toActor(authenticated, {
				principals: (a) => ({ account: `acct:${a.subject.id}`, person: "p-1" }),
				app: (a) => ({ userId: a.subject.id }),
			})
			expect(actor.principals).toEqual({ account: "acct:mary", person: "p-1" })
			expect(actor.app).toEqual({ userId: "mary" })
		})
	)
})
