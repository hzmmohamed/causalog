/**
 * The actor a check's `setup` runs as, so one setup serves every check as it serves `Verify.model`.
 */
import { Effect, Option } from "effect"
import { Actor } from "causalog"

/** Runs `setup` as the actor the caller provides, else the system actor `"causalog/testing"`. */
export const asSetupActor = <A, E, R>(setup: Effect.Effect<A, E, R>): Effect.Effect<A, E, Exclude<R, Actor.Actor>> =>
	Effect.flatMap(Effect.serviceOption(Actor.Host.Any), (provided) =>
		Actor.provide(Option.getOrElse(provided, () => Actor.system("causalog/testing")))(setup)
	) as never
