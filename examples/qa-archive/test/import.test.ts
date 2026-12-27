import { DateTime, Effect } from "effect"
import { describe, expect, it } from "vitest"
import { Cursors } from "../src/import/Cursors.ts"
import { importSite } from "../src/import/Import.ts"
import { after, eventsOf, fixtures, onMemory, snapshot } from "./support/store.ts"

const at = (iso: string) => DateTime.makeUnsafe(iso)
const run = onMemory

describe("the importer", () => {
	it("imports users, questions and answers up to the cutoff, in date order", async () => {
		const report = await run(importSite({ dir: fixtures, stage: 1, cutoff: after, cursors: Cursors.memory() }))
		expect(report.appended).toEqual({ UserRegistered: 4, QuestionAsked: 3, AnswerPosted: 3 })
		expect(report.eventsPerSecond).toBeGreaterThan(0)
	})

	it("post content comes from the first revisions, not the Posts snapshot", async () => {
		const questions = await run(
			Effect.gen(function* () {
				yield* importSite({ dir: fixtures, stage: 1, cutoff: after, cursors: Cursors.memory() })
				return yield* eventsOf("QuestionAsked")
			})
		)
		const first = questions.find((q) => q.payload.seId === 10)
		expect(first?.payload.body).toBe("The body as first asked.\n\n    a code line")
		expect(first?.payload.tagsRaw).toBe("<grinding><moka-pot>")
		expect(DateTime.formatIso(first!.occurredAt)).toBe("2016-02-01T10:00:00.000Z")
	})

	it("an answer to a missing question is skipped and counted", async () => {
		const report = await run(importSite({ dir: fixtures, stage: 1, cutoff: after, cursors: Cursors.memory() }))
		expect(report.skipped["AnswerPosted"]).toBe(1)
	})

	it("the community user and a deleted owner give no owner backlink", async () => {
		const [questions, answers] = await run(
			Effect.gen(function* () {
				yield* importSite({ dir: fixtures, stage: 1, cutoff: after, cursors: Cursors.memory() })
				return [yield* eventsOf("QuestionAsked"), yield* eventsOf("AnswerPosted")] as const
			})
		)
		const owners = Object.fromEntries([...questions, ...answers].map((e) => [e.payload.seId, e.backlinks.owner ?? null]))
		expect(owners[20]).toBeNull()
		expect(owners[21]).toBeNull()
		expect(owners[10]).not.toBeNull()
		expect(owners[11]).not.toBeNull()
	})

	it("a cutoff stops the import, and a later cutoff continues it", async () => {
		const once = await run(
			Effect.gen(function* () {
				yield* importSite({ dir: fixtures, stage: 1, cutoff: after, cursors: Cursors.memory() })
				return yield* snapshot
			})
		)
		const twice = await run(
			Effect.gen(function* () {
				const cursors = Cursors.memory()
				const first = yield* importSite({ dir: fixtures, stage: 1, cutoff: at("2016-02-02T00:00:00.000Z"), cursors })
				const second = yield* importSite({ dir: fixtures, stage: 1, cutoff: after, cursors })
				expect(first.appended["QuestionAsked"]).toBe(1)
				expect(second.appended["QuestionAsked"]).toBe(2)
				expect(second.appended["UserRegistered"] ?? 0).toBe(0)
				return yield* snapshot
			})
		)
		expect(twice).toEqual(once)
	})

	it("rows dated after the cutoff are not imported", async () => {
		const report = await run(importSite({ dir: fixtures, stage: 1, cutoff: at("2016-02-02T00:00:00.000Z"), cursors: Cursors.memory() }))
		expect(report.appended).toEqual({ UserRegistered: 4, QuestionAsked: 1, AnswerPosted: 1 })
	})
})
