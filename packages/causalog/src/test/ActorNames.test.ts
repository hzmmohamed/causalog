/**
 * #502 (API G4f): the actor's names. The host's plumbing of the actor's slot (`Any`, `key`, `schema`, `decode`)
 * moves under `Actor.Host`, and `Actor.layer` provides an actor as a layer (AU-10); the slot's type is named
 * `Actor`, not `Identifier` (AU-1); the actor's kinds are written in the casing of its methods and strengths
 * (AU-8); `Actor.test` takes one options object, and an actor that never authenticated has no authentication time
 * (AU-9).
 */
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Exit, Option, Schema as S } from "effect"
import { TestClock } from "effect/testing"

import * as Subject from "../access/Subject.js"
import * as Actor from "../Actor.js"
import * as Authentication from "../Authentication.js"
import * as Commands from "../Commands.js"
import { Memory } from "../memory.js"
import * as Model from "../Model.js"
import { libraryRegistry, MARY } from "./libraryFixture.js"

const { Command } = Model.kit(libraryRegistry)

/** Registers a member and replies with the strength the actor signed in with; it reads no kind. */
const Join = Command.make("Join", {
	description: "Registers a member; replies with how the actor signed in.",
	offline: true,
	input: {},
	emits: ["MemberRegistered"],
	reply: S.String,
	handle: (_input, chain) =>
		Effect.map(Effect.service(Actor.Service<unknown>()), (actor) => ({
			chain: chain.add("member", { tag: "MemberRegistered", payload: MARY, backlinks: {} }),
			reply: actor.authentication.strength,
		})),
})

const at = DateTime.makeUnsafe("2026-12-13T10:00:00Z")

const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: import.meta.dirname, encoding: "utf8" }).trim()

/** The repository's tracked files. */
const tracked = (): ReadonlyArray<string> =>
	execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
		.split("\0")
		.filter((path) => path !== "")

const THIS_FILE = "packages/causalog/src/test/ActorNames.test.ts"

/** The files C2 scans: `.ts` under packages' and examples' sources and tests, `.md`, `.ts` and `.vue` under docs-site. */
const scanned = (path: string): boolean =>
	path !== THIS_FILE &&
	!/(^|\/)(node_modules|dist)\//.test(path) &&
	((/^packages\/[^/]+\/src\//.test(path) && path.endsWith(".ts")) ||
		(/^examples\/[^/]+\/(src|test)\//.test(path) && path.endsWith(".ts")) ||
		(path.startsWith("docs-site/") &&
			!path.startsWith("docs-site/reference/") &&
			!path.startsWith("docs-site/.vitepress/cache/") &&
			/\.(md|ts|vue)$/.test(path)))

const OLD_NAME = /\bActor\.(Identifier|Any|key|schema|decode)\b/

describe("#502: the actor's names", () => {
	it.effect.fails("#502: the host's plumbing of the actor's slot is under Actor.Host", () =>
		Effect.gen(function* () {
			const fromModule = yield* Effect.promise(() => import("../Actor.js"))
			const fromRoot = (yield* Effect.promise(() => import("../index.js"))).Actor
			for (const namespace of [fromModule, fromRoot]) {
				const keys = Object.keys(namespace)
				expect(keys).toEqual(expect.arrayContaining(["Host", "layer"]))
				for (const moved of ["key", "Any", "schema", "decode"]) expect(keys).not.toContain(moved)
			}

			// @ts-expect-error #502: not built yet
			expect(Object.keys(Actor.Host)).toEqual(expect.arrayContaining(["Any", "key", "schema", "decode"]))
			// @ts-expect-error #502: not built yet
			expect(Actor.Host.key).toBe("causalog/Actor")
			// @ts-expect-error #502: not built yet
			const read = Effect.service(Actor.Host.Any)

			const a = Actor.test()
			expect(yield* read.pipe(Actor.provide(a))).toBe(a)

			const b = Actor.system("nightly")
			// @ts-expect-error #502: not built yet
			expect(yield* read.pipe(Effect.provide(Actor.layer(b)))).toBe(b)
		})
	)

	it.fails("#502: no source names the actor's slot by its old name or reaches the host's plumbing at the top of Actor", () => {
		const actorSource = readFileSync(join(root, "packages/causalog/src/Actor.ts"), "utf8")
		expect(actorSource).not.toMatch(/\bIdentifier\b/)

		// The pattern matches the old names and not the new ones, so an empty result is not a pattern that matches nothing.
		expect(OLD_NAME.test("R = EventStore | Actor.Identifier")).toBe(true)
		expect(OLD_NAME.test("Layer.succeed(Actor.Any, Actor.test())")).toBe(true)
		expect(OLD_NAME.test("Effect.service(Actor.Host.Any)")).toBe(false)

		const paths = tracked().filter(scanned)
		// The walk reaches each listed place, so an empty result is not an empty walk.
		for (const prefix of ["packages/causalog/src/", "packages/api/src/", "examples/company/src/", "examples/getting-started/test/", "docs-site/"])
			expect(paths.some((path) => path.startsWith(prefix)), prefix).toBe(true)
		expect(paths.some((path) => path.startsWith("docs-site/.vitepress/"))).toBe(true)

		const matching = paths.filter((path) => OLD_NAME.test(readFileSync(join(root, path), "utf8")))
		expect(matching).toEqual([])
	})

	it.effect.fails("#502: the actor's kinds are written in one casing with its methods and strengths", () =>
		Effect.gen(function* () {
			expect(Actor.test().kind).toBe("PERSON")
			expect(Actor.test({ kind: "BREAK_GLASS" }).kind).toBe("BREAK_GLASS")
			expect(Actor.anonymous.kind).toBe("ANONYMOUS")
			expect(Actor.system("nightly").kind).toBe("SYSTEM")
			const provider = Authentication.test({ "token-mary": { subject: "mary" } })
			const mary = yield* provider.authenticate(Authentication.bearer("token-mary"))
			expect(Authentication.toActor(mary).kind).toBe("PERSON")

			for (const literals of [Subject.TransportKind.literals, Actor.Method.literals, Actor.Strength.literals])
				for (const literal of literals) expect(literal).toMatch(/^[A-Z][A-Z_]*$/)

			// @ts-expect-error #502: not built yet
			const decode: (input: unknown) => Effect.Effect<Actor.Value, S.SchemaError> = Actor.Host.decode(S.Unknown)
			expect(yield* decode({ kind: "ANONYMOUS" })).toBe(Actor.anonymous)
			expect(Exit.isFailure(yield* Effect.exit(decode({ kind: "anonymous" })))).toBe(true)
			const person = {
				kind: "PERSON",
				principals: { account: "acc-1" },
				authentication: { method: "PASSWORD", strength: "SINGLE", at: "2026-12-13T10:00:00Z" },
				app: null,
			}
			const decoded = yield* decode(person)
			expect(decoded.kind).toBe("PERSON")
			expect(Exit.isFailure(yield* Effect.exit(decode({ ...person, kind: "person" })))).toBe(true)
		})
	)

	it.fails("#502: Actor.test takes one options object", () => {
		const lin = Actor.test({ app: { name: "Lin" }, principals: { account: "courier" } })
		expect(lin.app).toEqual({ name: "Lin" })
		expect(lin.principals).toEqual({ account: "courier" })

		const device = Actor.test({ principals: { account: "device-1" } })
		expect(device.app).toBeUndefined()
		expect(device.principals).toEqual({ account: "device-1" })

		const ada = Actor.test({ app: { name: "Ada" } })
		expect(ada.principals).toEqual({ account: "test-account" })
		expect(ada.authentication.method).toBe("PASSWORD")
		expect(ada.authentication.strength).toBe("SINGLE")
	})

	it.effect.fails("#502: an actor that never authenticated has no authentication time", () =>
		Effect.gen(function* () {
			expect(Actor.anonymous.authentication.at).toEqual(Option.none())
			expect(Actor.system("nightly").authentication.at).toEqual(Option.none())

			const person = Actor.make({
				principals: { account: "acc-1" },
				authentication: { method: "PASSKEY", strength: "HARDWARE", at },
				app: {},
			})
			expect(person.authentication.at).toEqual(Option.some(at))
			const provider = Authentication.test({ "token-mary": { subject: "mary", at } })
			const mary = Authentication.toActor(yield* provider.authenticate(Authentication.bearer("token-mary")))
			expect(mary.authentication.at).toEqual(Option.some(at))

			// The TestClock starts at 0, the epoch: an actor with no time is not within any window of it.
			expect(yield* Actor.within(Actor.anonymous, "5 minutes")).toBe(false)
			expect(yield* Actor.within(Actor.system("nightly"), "5 minutes")).toBe(false)

			yield* TestClock.setTime(DateTime.toEpochMillis(at) + 4 * 60_000)
			expect(yield* Actor.within(person, "5 minutes")).toBe(true)
			yield* TestClock.setTime(DateTime.toEpochMillis(at) + 6 * 60_000)
			expect(yield* Actor.within(person, "5 minutes")).toBe(false)
		})
	)

	it.effect("#502: a test actor with no options is a password sign-in of the test account that a command runs as", () =>
		Effect.gen(function* () {
			const actor = Actor.test()
			expect(actor.principals).toEqual({ account: "test-account" })
			expect(actor.authentication.method).toBe("PASSWORD")
			expect(actor.authentication.strength).toBe("SINGLE")
			expect(Actor.atLeast(Actor.test(), "SINGLE")).toBe(true)
			expect(Actor.atLeast(Actor.test(), "MULTI")).toBe(false)

			const result = yield* Commands.run(Join, {}).pipe(Actor.provide(Actor.test()))
			expect(result.appended).toHaveLength(1)
			expect(result.reply).toBe("SINGLE")
		}).pipe(Effect.provide(Memory.layer(libraryRegistry)))
	)
})
