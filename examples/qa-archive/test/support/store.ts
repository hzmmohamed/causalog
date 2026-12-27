/** What the import tests read back: every event's id by tag, and one tag's events. */
import { Actor, EventStore } from "causalog"
import { Memory } from "causalog/memory"
import { DateTime, Effect, Stream } from "effect"
import { Filter } from "../../src/kit.ts"
import { registryAt } from "../../src/model.ts"

export const fixtures = new URL("../fixtures/site/", import.meta.url).pathname
export const after = DateTime.makeUnsafe("2030-01-01T00:00:00.000Z")
export const tags = ["UserRegistered", "QuestionAsked", "AnswerPosted"] as const

/** Runs `effect` as the import's actor over a new memory store at stage 1. */
export const onMemory = <A, E>(effect: Effect.Effect<A, E, any>): Promise<A> =>
	Effect.runPromise(effect.pipe(Actor.asSystem("import"), Effect.provide(Memory.layer(registryAt(1)))) as Effect.Effect<A, E>)

/** Every event of each tag, decoded. */
export const eventsOf = <const T extends (typeof tags)[number]>(tag: T) =>
	Effect.gen(function* () {
		const store = yield* EventStore.for(registryAt(1))
		return yield* Stream.runCollect(yield* store.query(Filter.tag(tag)))
	})

/** The ids of every event, by tag, sorted. */
export const snapshot = Effect.gen(function* () {
	const out: Record<string, ReadonlyArray<string>> = {}
	for (const tag of tags) out[tag] = (yield* eventsOf(tag)).map((e) => e.id as string).sort()
	return out
})
