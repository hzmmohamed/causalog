/** @effect-diagnostics floatingEffect:skip-file */
// Type tests for the `Actor` value (I02): `Commands.run` requires an actor even
// when the command's `handle` does not read it; `Actor.provide` and
// `Actor.asSystem` remove the requirement; a policy is typed by the subject's
// attributes. Checked by `pnpm typecheck`.

import { DateTime, Effect } from "effect"
import { expectTypeOf } from "vitest"

import * as Access from "../access/Access.js"
import * as Actor from "../Actor.js"
import * as Authentication from "../Authentication.js"
import * as Commands from "../Commands.js"
import * as Model from "../Model.js"
import { libraryRegistry, MARY } from "./libraryFixture.js"

import type { CommandDomainError, CommandInfrastructureError } from "../CommandBuilder.js"
import type { EventStore } from "../EventStore.js"

const { Command } = Model.kit(libraryRegistry)

// A command whose handle reads no service.
const Register = Command.make("Register", {
	description: "Registers a member.",
	offline: true,
	input: {},
	emits: ["MemberRegistered"],
	handle: (_input, chain) => chain.add("member", { tag: "MemberRegistered", payload: MARY, backlinks: {} }),
})

type Errors = CommandDomainError | CommandInfrastructureError

// @ts-expect-error -- Commands.run without an actor does not compile
const withoutActor: Effect.Effect<unknown, Errors, EventStore> = Commands.run(Register, {})
const provided: Effect.Effect<unknown, Errors, EventStore> = Commands.run(Register, {}).pipe(
	Actor.provide(Actor.test())
)
const asSystem: Effect.Effect<unknown, Errors, EventStore> = Commands.run(Register, {}).pipe(Actor.asSystem("job"))
const anonymous: Effect.Effect<unknown, Errors, EventStore> = Commands.run(Register, {}).pipe(
	Actor.provide(Actor.anonymous)
)
void withoutActor
void provided
void asSystem
void anonymous

// A policy over attributes the actor type lacks does not accept that actor.
const byDepot: Access.Policy<{ readonly depot: string }> = {
	name: "byDepot",
	allows: ({ subject }) => subject.app.depot === "Cairo",
}
const courier = Actor.make({
	principals: { account: "acc-1" },
	authentication: { method: "PASSWORD", strength: "SINGLE", at: DateTime.makeUnsafe(0) },
	app: { name: "Ada" },
})
// @ts-expect-error -- the courier's app has no `depot`
byDepot.allows({ command: "Register", subject: courier })
Access.allowAll.allows({ command: "Register", subject: courier })

// A system actor is not built from a literal: it needs the module's symbol.
// @ts-expect-error -- a plain object is not an actor value
const forged: Actor.System = { kind: "SYSTEM", name: "job" }
void forged

// #502: the slot's name in what `Commands.run` requires is `Actor`.
expectTypeOf<Effect.Services<ReturnType<typeof Commands.run<typeof Register>>>>().toEqualTypeOf<EventStore | Actor.Actor>()

// #502: `Actor.make` and `Actor.test` return a person unless `kind` is given; `Authentication.toActor` a person.
expectTypeOf(courier).toEqualTypeOf<Actor.Person<{ name: string }>>()
expectTypeOf(Actor.test()).toEqualTypeOf<Actor.Person<undefined>>()
expectTypeOf(Actor.test({ app: { name: "Ada" } })).toEqualTypeOf<Actor.Person<{ name: string }>>()
expectTypeOf(Actor.test({ kind: "BREAK_GLASS" })).toEqualTypeOf<Actor.BreakGlass<undefined>>()
expectTypeOf(
	Actor.make({
		kind: "BREAK_GLASS",
		principals: {},
		authentication: { method: "PASSWORD", strength: "SINGLE", at: DateTime.makeUnsafe(0) },
		app: { name: "Ada" },
	})
).toEqualTypeOf<Actor.BreakGlass<{ name: string }>>()
declare const authenticated: Authentication.Authenticated
expectTypeOf(Authentication.toActor(authenticated)).toEqualTypeOf<Actor.Person<undefined>>()
expectTypeOf(Authentication.toActor(authenticated, { app: () => ({ name: "Ada" }) })).toEqualTypeOf<
	Actor.Person<{ name: string }>
>()

// #502: `Actor.test` takes one options object, so a bare app is refused.
// @ts-expect-error -- the app goes under `app`
Actor.test({ name: "Ada" })
