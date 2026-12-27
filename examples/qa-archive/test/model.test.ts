import { NodeFileSystem } from "@effect/platform-node"
import { Actor, Commands, Deployment, EventStore, Queries } from "causalog"
import type { EventStoreReader } from "causalog/store"
import { Memory } from "causalog/memory"
import { Verify } from "@causalog/testing"
import { DateTime, Effect } from "effect"
import { beforeAll, describe, expect, it } from "vitest"
import { modelAt, registryAt } from "../src/model.ts"
import { ImportAnswer, ImportQuestion, ImportUser } from "../src/stages/1-qa/commands.ts"
import { NewestQuestions, QuestionThread } from "../src/stages/1-qa/queries.ts"

const at = (iso: string) => DateTime.makeUnsafe(iso)

const run = <A, E>(effect: Effect.Effect<A, E, EventStore | EventStoreReader | Actor.Identifier>) =>
	Effect.runPromise(effect.pipe(Actor.asSystem("import"), Effect.provide(Memory.layer(registryAt(1)))) as Effect.Effect<A, E>)

const setup = Effect.gen(function* () {
	const user = (yield* Commands.run(ImportUser, { seId: 1, displayName: "Ada", at: at("2016-01-02T10:00:00.000Z") })).ids.user
	yield* Commands.run(ImportQuestion, { seId: 10, title: "Grind?", body: "How fine?", tagsRaw: "<grinding>", owner: user, at: at("2016-02-01T10:00:00.000Z") })
}).pipe(Actor.asSystem("import"), Effect.orDie)

describe("stage 1's model", () => {
	beforeAll(async () => {
		await Effect.runPromise(Verify.model(modelAt(1), { setup, budget: Verify.budget.small, seed: 1 }) as Effect.Effect<unknown, unknown>)
	}, 120_000)

	it("stage 1 imports a question and its answers, dated by the dump", async () => {
		const posts = await run(
			Effect.gen(function* () {
				const user = (yield* Commands.run(ImportUser, { seId: 1, displayName: "Ada", at: at("2016-01-02T10:00:00.000Z") })).ids.user
				const question = (yield* Commands.run(ImportQuestion, { seId: 10, title: "Grind?", body: "How fine?", tagsRaw: "<grinding>", owner: user, at: at("2016-02-01T10:00:00.000Z") })).ids.question
				yield* Commands.run(ImportAnswer, { seId: 12, body: "Coarser.", question, owner: user, at: at("2016-02-02T09:00:00.000Z") })
				const last = yield* Commands.run(ImportAnswer, { seId: 11, body: "Fine.", question, at: at("2016-02-01T12:00:00.000Z") })
				return (yield* Queries.run(QuestionThread, { question }, { after: last })).value
			})
		)
		expect(posts.map((p) => p.seId)).toEqual([10, 11, 12])
		expect(posts.map((p) => p.at)).toEqual(["2016-02-01T10:00:00.000Z", "2016-02-01T12:00:00.000Z", "2016-02-02T09:00:00.000Z"])
		expect(posts[0]?.kind).toBe("question")
		expect(posts[1]?.owner).toBeUndefined()
	})

	it("an import run twice appends once", async () => {
		const count = await run(
			Effect.gen(function* () {
				const input = { seId: 10, title: "Grind?", body: "How fine?", tagsRaw: "<grinding>", at: at("2016-02-01T10:00:00.000Z") }
				const first = yield* Commands.run(ImportQuestion, input)
				const second = yield* Commands.run(ImportQuestion, input)
				expect(second.ids.question).toBe(first.ids.question)
				const store = yield* EventStore.for(registryAt(1))
				return yield* store.count(QuestionThread.sources({ question: first.ids.question }))
			})
		)
		expect(count).toBe(1)
	})

	it("a question without an owner imports", async () => {
		const listed = await run(
			Effect.gen(function* () {
				const done = yield* Commands.run(ImportQuestion, { seId: 20, title: "No owner", body: "?", tagsRaw: "<espresso>", at: at("2016-02-03T08:00:00.000Z") })
				const thread = yield* Queries.run(QuestionThread, { question: done.ids.question }, { after: done })
				expect(thread.value[0]?.owner).toBeUndefined()
				return (yield* Queries.run(NewestQuestions, {}, { after: done })).value
			})
		)
		expect(listed.map((q) => q.seId)).toEqual([20])
	})

	it("the gate accepts stage 1 over nothing", async () => {
		const findings = await Effect.runPromise(Deployment.check(modelAt(1), {}).pipe(Effect.provide(NodeFileSystem.layer)))
		expect(findings).toEqual([])
	})
})
