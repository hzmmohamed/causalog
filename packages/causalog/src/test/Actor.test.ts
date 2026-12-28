/**
 * The library's `Actor` value (I02): a command reads how the actor
 * authenticated, `identity` runs at most once, strength helpers, the system
 * actor cannot come from a transport, and `Access.allowAll`.
 */
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Exit, Option, Schema as S } from "effect"
import { TestClock } from "effect/testing"

import * as Access from "../access/Access.js"
import * as Actor from "../Actor.js"
import * as Commands from "../Commands.js"
import { Memory } from "../memory.js"
import * as Model from "../Model.js"
import { libraryRegistry, MARY } from "./libraryFixture.js"

const { Command } = Model.kit(libraryRegistry)
class Member extends Actor.Service<Member>()("Member", { app: S.Struct({ name: S.String }) }) {}

const Join = Command.make("Join", {
	description: "Registers the actor as a member; replies with how they signed in.",
	offline: true,
	input: {},
	emits: ["MemberRegistered"],
	reply: S.String,
	handle: (_input, chain) =>
		Effect.map(Effect.service(Member), (actor) => ({
			chain: chain.add("member", {
				tag: "MemberRegistered",
				payload: { ...MARY, name: actor.kind === "PERSON" ? actor.app.name : actor.kind },
				backlinks: {},
			}),
			reply: actor.authentication.strength,
		})),
})

const at = DateTime.makeUnsafe("2026-12-13T10:00:00Z")
const passkey = Actor.make({
	principals: { account: "acc-1" },
	authentication: { method: "PASSKEY", strength: "HARDWARE", at },
	app: { name: "Mary" },
})

describe("Actor (I02)", () => {
	it.effect("a command reads actor.authentication.strength", () =>
		Effect.gen(function* () {
			const { reply } = yield* Commands.run(Join, {}).pipe(Actor.provide(passkey))
			expect(reply).toBe("HARDWARE")
			const asJob = yield* Commands.run(Join, {}).pipe(Actor.asSystem("nightly"))
			expect(asJob.reply).toBe("NONE")
		}).pipe(Effect.provide(Memory.layer(libraryRegistry)))
	)

	it.effect("identity is evaluated at most once per actor", () =>
		Effect.gen(function* () {
			let runs = 0
			const actor = Actor.make({
				principals: { account: "acc-1" },
				authentication: { method: "PASSWORD", strength: "SINGLE", at },
				identity: Effect.sync(() => {
					runs += 1
					return Option.some({ verified: true })
				}),
				app: undefined,
			})
			expect(runs).toBe(0)
			const both = yield* Effect.all([actor.identity, actor.identity], { concurrency: "unbounded" })
			yield* actor.identity
			expect(runs).toBe(1)
			expect(both).toEqual([Option.some({ verified: true }), Option.some({ verified: true })])
			expect(yield* Actor.anonymous.identity).toEqual(Option.none())
		})
	)

	it("atLeast orders strengths", () => {
		expect(Actor.atLeast(passkey, "MULTI")).toBe(true)
		expect(Actor.atLeast(passkey, "HARDWARE")).toBe(true)
		expect(Actor.atLeast(Actor.test(), "MULTI")).toBe(false)
		expect(Actor.atLeast(Actor.anonymous, "BEARER")).toBe(false)
		expect(Actor.atLeast(Actor.anonymous, "NONE")).toBe(true)
	})

	it.effect("within compares the authentication time with the clock", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(DateTime.toEpochMillis(at) + 4 * 60_000)
			expect(yield* Actor.within(passkey, "5 minutes")).toBe(true)
			yield* TestClock.setTime(DateTime.toEpochMillis(at) + 6 * 60_000)
			expect(yield* Actor.within(passkey, "5 minutes")).toBe(false)
		})
	)

	it.effect("decodes a person and the anonymous actor from a transport", () =>
		Effect.gen(function* () {
			const decode = Actor.Host.decode(S.Struct({ name: S.String }))
			const person = yield* decode({
				kind: "PERSON",
				principals: { account: "acc-1" },
				authentication: { method: "PASSWORD", strength: "SINGLE", at: "2026-12-13T10:00:00Z" },
				app: { name: "Mary" },
			})
			expect(person.kind).toBe("PERSON")
			expect(person.app).toEqual({ name: "Mary" })
			expect(person.presented).toEqual([])
			expect(yield* person.identity).toEqual(Option.none())
			expect(Actor.isActor(person)).toBe(true)
			expect(yield* decode({ kind: "ANONYMOUS" })).toBe(Actor.anonymous)
		})
	)

	it.effect("decoding a system actor from JSON fails", () =>
		Effect.gen(function* () {
			const decode = Actor.Host.decode(S.Unknown)
			const exit = yield* Effect.exit(decode(JSON.parse(JSON.stringify(Actor.system("nightly")))))
			expect(Exit.isFailure(exit)).toBe(true)
			const forged = yield* Effect.exit(
				decode({
					kind: "SYSTEM",
					name: "nightly",
					principals: {},
					authentication: { method: "NONE", strength: "NONE", at: "1970-01-01T00:00:00Z" },
				})
			)
			expect(Exit.isFailure(forged)).toBe(true)
		})
	)

	it("only Actor.system builds a system actor", () => {
		const job = Actor.system("nightly")
		expect(Actor.isSystem(job)).toBe(true)
		expect(job.name).toBe("nightly")
		const lookalike = { ...job }
		expect(Actor.isSystem(lookalike)).toBe(false)
		expect(Actor.isSystem(Actor.anonymous)).toBe(false)
	})

	it("Actor.test builds a person for fixtures; Access.allowAll allows it", () => {
		const actor = Actor.test({ app: { name: "Mary" }, kind: "BREAK_GLASS" })
		expect(actor.kind).toBe("BREAK_GLASS")
		expect(actor.principals).toEqual({ account: "test-account" })
		expect(Access.allowAll.allows({ command: "Join", subject: actor })).toBe(true)
		expect(Access.allowAll.allows({ command: "Join", subject: Actor.anonymous })).toBe(true)
	})
})
