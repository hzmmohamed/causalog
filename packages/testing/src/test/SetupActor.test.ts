/**
 * One `setup` serves every check: a setup that reads the actor runs in `Explore`, `Story`, `Replicas`, `Rules` and
 * `Shrink` as it does in `Verify.model`, as the caller's actor, else the system actor `"causalog/testing"`.
 */
import { describe, expect, it } from "@effect/vitest"
import { Actor, EventStore } from "causalog"
import { Effect } from "effect"

import * as Explore from "../laws/Explore.js"
import * as Replicas from "../laws/Replicas.js"
import * as Rules from "../laws/Rules.js"
import * as Story from "../Story.js"
import { Library, probeSetup, setup } from "./libraryModel.js"

/** `inner`, after it records who it ran as. */
const reading = (seen: Array<string>, inner: Effect.Effect<unknown, unknown, EventStore>) =>
	Effect.gen(function* () {
		const actor = yield* Actor.Host.Any
		seen.push(actor.kind === "SYSTEM" ? actor.name : actor.kind)
		return yield* inner
	})

describe("a setup that reads the actor", () => {
	it.effect("runs in Explore, Story, Replicas and Rules as the system actor when the caller provides none", () =>
		Effect.gen(function* () {
			const seen: Array<string> = []
			const actorSetup = reading(seen, setup)
			yield* Explore.run(Library, { setup: actorSetup, depth: 1 })
			yield* Story.make(Library).given(actorSetup).when(Library.commands.RegisterMember, { name: "Eve" }).then(["MemberRegistered"]).run()
			yield* Effect.scoped(Replicas.make(Library, { replicas: 2, setup: actorSetup }))
			yield* Rules.lint(Library, { setup: actorSetup, footprintSetup: reading(seen, probeSetup), depth: 1 })
			expect(seen.length).toBeGreaterThanOrEqual(5)
			expect(new Set(seen)).toEqual(new Set(["causalog/testing"]))
		})
	)

	it.effect("runs as the caller's actor when one is provided", () =>
		Effect.gen(function* () {
			const seen: Array<string> = []
			yield* Explore.run(Library, { setup: reading(seen, setup), depth: 1 }).pipe(Actor.provide(Actor.system("desk")))
			expect(new Set(seen)).toEqual(new Set(["desk"]))
		})
	)
})
