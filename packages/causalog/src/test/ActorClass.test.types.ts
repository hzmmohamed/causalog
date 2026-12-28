/** @effect-diagnostics floatingEffect:skip-file */
// Type tests for the actor class (#538, AU-2): `Courier.app` and `Courier.actor` require the class, and
// `Courier.provide` and `Actor.provide` both remove it, since every actor class views the one slot. A command that
// reads the class has it in what `Commands.run` needs. Checked by `pnpm typecheck`.

import { Context, Effect, Option, Schema as S } from "effect"
import { expectTypeOf } from "vitest"

import * as Actor from "../Actor.js"
import * as Commands from "../Commands.js"
import * as Model from "../Model.js"
import { libraryRegistry } from "./libraryFixture.js"

import type { EventStore } from "../EventStore.js"

class Courier extends Actor.Service<Courier>()("Courier", { app: S.Struct({ name: S.String }) }) {}
class Clerk extends Actor.Service<Clerk>()("Clerk", { app: S.Struct({ desk: S.Number }) }) {}

// The class's reads require it, typed by its application's value.
expectTypeOf(Courier.app).toEqualTypeOf<Effect.Effect<Option.Option<{ readonly name: string }>, never, Courier>>()
expectTypeOf(Courier.actor).toEqualTypeOf<Effect.Effect<Actor.Value<{ readonly name: string }>, never, Courier>>()
expectTypeOf(Courier.actorName).toEqualTypeOf<"Courier">()
expectTypeOf(Courier.key).toEqualTypeOf<"causalog/Actor">()

// Two classes are two requirements…
expectTypeOf<Courier>().not.toEqualTypeOf<Clerk>()

// …and providing either, or the slot itself, removes the class.
const lin = Actor.test({ app: { name: "Lin" } })
expectTypeOf(Courier.app.pipe(Courier.provide(lin))).toEqualTypeOf<
	Effect.Effect<Option.Option<{ readonly name: string }>>
>()
expectTypeOf(Courier.app.pipe(Actor.provide(lin))).toEqualTypeOf<Effect.Effect<Option.Option<{ readonly name: string }>>>()
expectTypeOf(Courier.app.pipe(Actor.asSystem("nightly"))).toEqualTypeOf<
	Effect.Effect<Option.Option<{ readonly name: string }>>
>()
// Other requirements stay.
class Clock extends Context.Service<Clock, { readonly now: number }>()("Clock") {}
expectTypeOf(Effect.andThen(Courier.app, Effect.service(Clock)).pipe(Courier.provide(lin))).toEqualTypeOf<
	Effect.Effect<Clock["Service"], never, Clock>
>()

// `provide` takes the class's own actor value.
// @ts-expect-error -- a clerk's value is not a courier's
Courier.provide(Actor.test({ app: { desk: 3 } }))

// As a key, the class names the slot: a request context built with it is the actor's context.
expectTypeOf(Context.make(Courier, lin)).toEqualTypeOf<Context.Context<Actor.Actor>>()

// A command that reads the class needs it, and `Commands.run` under the class's `provide` needs only the store.
const { Command } = Model.kit(libraryRegistry)
const Join = Command.make("Join", {
	description: "Registers the courier running it.",
	offline: true,
	input: {},
	emits: ["MemberRegistered"],
	handle: (_input, chain) =>
		Effect.map(Courier.app, (app) =>
			chain.add("member", {
				tag: "MemberRegistered",
				payload: { name: Option.match(app, { onNone: () => "unknown", onSome: ({ name }) => name }) },
				backlinks: {},
			})
		),
})
// @ts-expect-error -- the courier is not provided
const withoutCourier: Effect.Effect<unknown, unknown, EventStore> = Commands.run(Join, {})
const asCourier: Effect.Effect<unknown, unknown, EventStore> = Commands.run(Join, {}).pipe(Courier.provide(lin))
const asSlot: Effect.Effect<unknown, unknown, EventStore> = Commands.run(Join, {}).pipe(Actor.provide(Actor.anonymous))
void withoutCourier
void asCourier
void asSlot

// The wire schema of the class's value.
expectTypeOf(Actor.Host.decode(Courier)).returns.toEqualTypeOf<
	Effect.Effect<Actor.Value<{ readonly name: string }>, S.SchemaError>
>()
