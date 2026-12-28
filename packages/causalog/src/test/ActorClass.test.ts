/**
 * #538 (API G6g): the application's actor as a class. `class Courier extends Actor.Service<Courier>()("Courier",
 * { app })` is a typed view of the one actor slot (`"causalog/Actor"`): `Courier.app` reads the application's value
 * (`Option`), `Courier.actor` the whole value, `Courier.provide` puts one in, and `Actor.Host.schema` and
 * `Actor.Host.decode` take the class as the transport's schema of `app` (AU-2). `Model.make` records the class its
 * commands read (`actor:`).
 */
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "@effect/vitest"
import { Context, Effect, Exit, Option, Schema as S } from "effect"

import * as Actor from "../Actor.js"
import * as Commands from "../Commands.js"
import { EventStore } from "../EventStore.js"
import { Memory } from "../memory.js"
import * as Model from "../Model.js"
import { libraryRegistry } from "./libraryFixture.js"

const { Command } = Model.kit(libraryRegistry)

type Name = { readonly name: string }
type Desk = { readonly desk: number }
/** What a command's run gives that these tests read: the ids it appended. */
type Ran = { readonly appended: ReadonlyArray<string> }

/** A command's run, with the store it ran on: the names of the members it registered. */
const registered = (run: Effect.Effect<Ran, unknown, EventStore>) =>
	Effect.gen(function* () {
		const { appended } = yield* run
		const store = yield* EventStore.for(libraryRegistry)
		return yield* Effect.forEach(appended, (id) => Effect.map(store.getById(id, "MemberRegistered"), (event) => event.payload.name))
	}).pipe(Effect.provide(Memory.layer(libraryRegistry)))

/** The name an application's value gives a member, `"unknown"` when there is none. */
const nameOf = (app: Option.Option<Name>): string => Option.match(app, { onNone: () => "unknown", onSome: ({ name }) => name })

const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: import.meta.dirname, encoding: "utf8" }).trim()

/** The repository's tracked files. */
const tracked = (): ReadonlyArray<string> =>
	execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
		.split("\0")
		.filter((path) => path !== "")

const isTestFile = (path: string): boolean => /\.test(\.types)?\.ts$/.test(path) || /(^|\/)test\//.test(path)

/**
 * C4's files: `.ts` under packages' sources (test files and `test/` directories excluded) and under examples'
 * sources and tests, the packages' READMEs and AGENTS.md, the core's concept guides, and the docs site's pages,
 * scripts and components (its generated reference excluded).
 */
const shipped = (path: string): boolean =>
	!/(^|\/)(node_modules|dist)\//.test(path) &&
	((/^packages\/[^/]+\/src\//.test(path) && path.endsWith(".ts") && !isTestFile(path.slice(path.indexOf("/src/") + 5))) ||
		(/^examples\/[^/]+\/(src|test)\//.test(path) && path.endsWith(".ts")) ||
		/^packages\/[^/]+\/(README|AGENTS)\.md$/.test(path) ||
		(path.startsWith("packages/causalog/docs/concepts/") && path.endsWith(".md")) ||
		(path.startsWith("docs-site/") &&
			!path.startsWith("docs-site/reference/") &&
			!path.startsWith("docs-site/.vitepress/cache/") &&
			/\.(md|ts|vue)$/.test(path)))

/** The actor's function form: a call with no arguments that is not called again (the class form is). */
const FUNCTION_FORM = /Actor\.Service<[^()]*>\(\)(?!\s*\()/

describe("#538: the actor class", () => {
	it.effect.fails("#538: an actor class reads the application's value of a person and of a break-glass member, and none for the others", () =>
		Effect.gen(function* () {
			// @ts-expect-error #538: not built yet
			class Courier extends Actor.Service<Courier>()("Courier", { app: S.Struct({ name: S.String }) }) {}

			const lin = Actor.test({ app: { name: "Lin" } })
			const ada = Actor.test({ app: { name: "Ada" }, kind: "BREAK_GLASS" })
			// @ts-expect-error #538: not built yet
			const linApp: Effect.Effect<Option.Option<Name>> = Courier.app.pipe(Courier.provide(lin))
			// @ts-expect-error #538: not built yet
			const adaApp: Effect.Effect<Option.Option<Name>> = Courier.app.pipe(Courier.provide(ada))
			// @ts-expect-error #538: not built yet
			const anonymousApp: Effect.Effect<Option.Option<Name>> = Courier.app.pipe(Actor.provide(Actor.anonymous))
			// @ts-expect-error #538: not built yet
			const systemApp: Effect.Effect<Option.Option<Name>> = Courier.app.pipe(Actor.asSystem("nightly"))
			// @ts-expect-error #538: not built yet
			const linActor: Effect.Effect<Actor.Value<Name>> = Courier.actor.pipe(Courier.provide(lin))

			expect(yield* linApp).toEqual(Option.some({ name: "Lin" }))
			expect(yield* adaApp).toEqual(Option.some({ name: "Ada" }))
			expect(yield* anonymousApp).toEqual(Option.none())
			expect(yield* systemApp).toEqual(Option.none())
			expect(yield* linActor).toBe(lin)

			// @ts-expect-error #538: not built yet
			class Clerk extends Actor.Service<Clerk>()("Clerk", { app: S.Struct({ desk: S.Number }) }) {}
			// @ts-expect-error #538: not built yet
			const deskApp: Effect.Effect<Option.Option<Desk>> = Clerk.app.pipe(Clerk.provide(Actor.test({ app: { desk: 3 } })))

			expect(yield* deskApp).toEqual(Option.some({ desk: 3 }))
		})
	)

	it.effect.fails("#538: every actor class is a typed view of the one actor slot, and a command reads it", () =>
		Effect.gen(function* () {
			// @ts-expect-error #538: not built yet
			class Courier extends Actor.Service<Courier>()("Courier", { app: S.Struct({ name: S.String }) }) {}
			// @ts-expect-error #538: not built yet
			class Clerk extends Actor.Service<Clerk>()("Clerk", { app: S.Struct({ desk: S.Number }) }) {}

			expect(Actor.Host.key).toBe("causalog/Actor")
			// @ts-expect-error #538: not built yet
			expect(Courier.key).toBe(Actor.Host.key)
			// @ts-expect-error #538: not built yet
			expect(Clerk.key).toBe(Actor.Host.key)

			const a = Actor.test({ app: { name: "Lin" } })
			const b = Actor.test({ app: { name: "Ada" } })
			// @ts-expect-error #538: not built yet
			const slotUnderCourier: Effect.Effect<Actor.Value> = Effect.service(Actor.Host.Any).pipe(Courier.provide(a))
			// @ts-expect-error #538: not built yet
			const courierUnderActor: Effect.Effect<Actor.Value<Name>> = Actor.provide(b)(Courier.actor)

			expect(yield* slotUnderCourier).toBe(a)
			expect(yield* courierUnderActor).toBe(b)

			// @ts-expect-error #538: not built yet
			const courierApp: Effect.Effect<Option.Option<Name>, never, Courier> = Courier.app

			const Join = Command.make("Join", {
				description: "Registers the courier running it, by name.",
				offline: true,
				input: {},
				emits: ["MemberRegistered"],
				handle: (_input, chain) =>
					Effect.map(courierApp, (app) =>
						chain.add("member", { tag: "MemberRegistered", payload: { name: nameOf(app) }, backlinks: {} })
					),
			})

			// @ts-expect-error #538: not built yet
			const asLin: Effect.Effect<Ran, unknown, EventStore> = Commands.run(Join, {}).pipe(Courier.provide(a))
			// @ts-expect-error #538: not built yet
			const asAnonymous: Effect.Effect<Ran, unknown, EventStore> = Commands.run(Join, {}).pipe(Actor.provide(Actor.anonymous))

			expect(yield* registered(asLin)).toEqual(["Lin"])
			expect(yield* registered(asAnonymous)).toEqual(["unknown"])
		})
	)

	it.effect.fails("#538: an actor class gives the wire schema of its application's value", () =>
		Effect.gen(function* () {
			// @ts-expect-error #538: not built yet
			class Courier extends Actor.Service<Courier>()("Courier", { app: S.Struct({ name: S.String }) }) {}

			const p = {
				kind: "PERSON",
				principals: { account: "acc-1" },
				authentication: { method: "PASSWORD", strength: "SINGLE", at: "2026-12-13T10:00:00Z" },
				app: { name: "Lin" },
			}
			// @ts-expect-error #538: not built yet
			const courierSchema: S.Decoder<unknown> = Actor.Host.schema(Courier)
			expect(() => S.decodeUnknownSync(courierSchema)(p)).not.toThrow()
			expect(() => S.decodeUnknownSync(courierSchema)({ ...p, app: {} })).toThrow()

			// @ts-expect-error #538: not built yet
			const decodeCourier: (input: unknown) => Effect.Effect<Actor.Value<Name>, S.SchemaError> = Actor.Host.decode(Courier)
			const lin = yield* decodeCourier(p)
			expect(lin.kind).toBe("PERSON")
			expect(lin.app).toEqual({ name: "Lin" })
			expect(lin.principals).toEqual({ account: "acc-1" })
			expect(yield* decodeCourier({ kind: "ANONYMOUS" })).toBe(Actor.anonymous)

			// @ts-expect-error #538: not built yet
			class Clerk extends Actor.Service<Clerk>()("Clerk", { app: S.Struct({ desk: S.Number }) }) {}

			const atDesk = { ...p, app: { desk: 3 } }
			const deskAsText = { ...p, app: { desk: "3" } }
			// @ts-expect-error #538: not built yet
			const clerkSchema: S.Decoder<unknown> = Actor.Host.schema(Clerk)
			expect(() => S.decodeUnknownSync(clerkSchema)(atDesk)).not.toThrow()
			expect(() => S.decodeUnknownSync(clerkSchema)(deskAsText)).toThrow()
			// @ts-expect-error #538: not built yet
			const decodeClerk: (input: unknown) => Effect.Effect<Actor.Value<Desk>, S.SchemaError> = Actor.Host.decode(Clerk)
			expect((yield* decodeClerk(atDesk)).app).toEqual({ desk: 3 })
			expect(Exit.isFailure(yield* Effect.exit(decodeClerk(deskAsText)))).toBe(true)
		})
	)

	it.fails("#538: no shipped source or guide declares the actor with the function form", () => {
		// The check flags the function form and not the class form, so an empty result is not a check that flags nothing.
		expect(FUNCTION_FORM.test("const Member = Actor.Service<{ readonly name: string }>()")).toBe(true)
		expect(FUNCTION_FORM.test(`class Courier extends Actor.Service<Courier>()("Courier", {`)).toBe(false)

		const paths = tracked().filter(shipped)
		// The walk reaches each listed place, and leaves out tests and the generated reference, so an empty result is
		// not an empty walk.
		for (const prefix of [
			"packages/causalog/src/",
			"packages/api/src/",
			"packages/causalog/README.md",
			"packages/causalog/AGENTS.md",
			"packages/causalog/docs/concepts/",
			"examples/company/src/",
			"examples/getting-started/test/",
			"docs-site/guide/",
		])
			expect(paths.some((path) => path.startsWith(prefix)), prefix).toBe(true)
		expect(paths.filter((path) => path.startsWith("docs-site/reference/"))).toEqual([])
		expect(paths.filter((path) => /^packages\/[^/]+\/src\/(.*\/)?(test\/|[^/]*\.test(\.types)?\.ts$)/.test(path))).toEqual([])

		const flagged = paths.filter((path) => FUNCTION_FORM.test(readFileSync(join(root, path), "utf8")))
		expect(flagged).toEqual([])
	})

	it.effect.fails("#538: a model records the actor class its commands read", () =>
		Effect.gen(function* () {
			// @ts-expect-error #538: not built yet
			class Courier extends Actor.Service<Courier>()("Courier", { app: S.Struct({ name: S.String }) }) {}
			// @ts-expect-error #538: not built yet
			class Clerk extends Actor.Service<Clerk>()("Clerk", { app: S.Struct({ desk: S.Number }) }) {}

			// @ts-expect-error #538: not built yet
			const courierApp: Effect.Effect<Option.Option<Name>, never, Courier> = Courier.app
			const Join = Command.make("Join", {
				description: "Registers the courier running it, by name.",
				offline: true,
				input: {},
				emits: ["MemberRegistered"],
				handle: (_input, chain) =>
					Effect.map(courierApp, (app) =>
						chain.add("member", { tag: "MemberRegistered", payload: { name: nameOf(app) }, backlinks: {} })
					),
			})

			// @ts-expect-error #538: not built yet
			const library = Model.make("Library", { events: libraryRegistry, commands: [Join], queries: [], actor: Courier })
			// @ts-expect-error #538: not built yet
			expect(library.actor).toBe(Courier)
			// @ts-expect-error #538: not built yet
			const asLin: Effect.Effect<Ran, unknown, EventStore> = Commands.run(library.commands.Join, {}).pipe(Courier.provide(Actor.test({ app: { name: "Lin" } })))
			expect(yield* registered(asLin)).toEqual(["Lin"])

			// @ts-expect-error #538: not built yet
			const clerkApp: Effect.Effect<Option.Option<Desk>, never, Clerk> = Clerk.app
			const Register = Command.make("Register", {
				description: "Registers the clerk running it, by desk.",
				offline: true,
				input: {},
				emits: ["MemberRegistered"],
				handle: (_input, chain) =>
					Effect.map(clerkApp, (app) =>
						chain.add("member", {
							tag: "MemberRegistered",
							payload: { name: Option.match(app, { onNone: () => "no desk", onSome: ({ desk }) => `desk ${desk}` }) },
							backlinks: {},
						})
					),
			})

			// @ts-expect-error #538: not built yet
			const desks = Model.make("Desks", { events: libraryRegistry, commands: [Register], queries: [], actor: Clerk })
			// @ts-expect-error #538: not built yet
			expect(desks.actor).toBe(Clerk)
			const plain = Model.make("Desks", { events: libraryRegistry, commands: [Register], queries: [] })
			// @ts-expect-error #538: not built yet
			expect(plain.actor).toBeUndefined()

			const clerk = Actor.test({ app: { desk: 3 } })
			// @ts-expect-error #538: not built yet
			const inDesks: Effect.Effect<Ran, unknown, EventStore> = Commands.run(desks.commands.Register, {}).pipe(Clerk.provide(clerk))
			// @ts-expect-error #538: not built yet
			const inPlain: Effect.Effect<Ran, unknown, EventStore> = Commands.run(plain.commands.Register, {}).pipe(Clerk.provide(clerk))
			expect(yield* registered(inDesks)).toEqual(["desk 3"])
			expect(yield* registered(inPlain)).toEqual(["desk 3"])
		})
	)

	it.effect("#538: the actor's run-time slot is still causalog/Actor", () =>
		Effect.gen(function* () {
			class Slot extends Context.Service<Slot, unknown>()("causalog/Actor") {}

			const anonymous = yield* Effect.serviceOption(Slot).pipe(Actor.provide(Actor.anonymous))
			expect(Option.isSome(anonymous)).toBe(true)
			expect(Option.getOrThrow(anonymous)).toBe(Actor.anonymous)

			const system = yield* Effect.serviceOption(Slot).pipe(Actor.asSystem("nightly"))
			expect(Option.isSome(system)).toBe(true)
			const nightly = Option.getOrThrow(system) as Actor.Value
			expect(Actor.isSystem(nightly)).toBe(true)
			expect(nightly.kind === "SYSTEM" ? nightly.name : undefined).toBe("nightly")

			expect(yield* Effect.serviceOption(Slot)).toEqual(Option.none())
		})
	)
})
