import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DateTime, Effect, Result } from "effect"
import { describe, expect, it } from "vitest"
import { Cursors } from "../src/import/Cursors.ts"
import { importSite } from "../src/import/Import.ts"
import { importers } from "../src/import/Stage1Rows.ts"
import type { TableImporter } from "../src/import/Table.ts"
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

describe("watermarks and resuming", () => {
	it("watermark rows are skipped and counted", async () => {
		const dir = watermarked()
		const report = await run(importSite({ dir, stage: 1, cutoff: after, cursors: Cursors.memory() }))
		expect(report.skipped["watermark"]).toBe(2)
		expect(report.appended).toEqual({ UserRegistered: 4, QuestionAsked: 3, AnswerPosted: 3 })
	})

	it("an import killed halfway and run again ends the same", async () => {
		const clean = await run(
			Effect.gen(function* () {
				yield* importSite({ dir: fixtures, stage: 1, cutoff: after, cursors: Cursors.memory() })
				return yield* snapshot
			})
		)
		const path = join(mkdtempSync(join(tmpdir(), "qa-cursors-")), "memory.cursors.json")
		const resumed = await run(
			Effect.gen(function* () {
				const killed = yield* Effect.result(importSite({ dir: fixtures, stage: 1, cutoff: after, cursors: Cursors.file(path), importers: dyingAfter(5) }))
				expect(Result.isFailure(killed)).toBe(true)
				const halfway = yield* snapshot
				expect(Object.values(halfway).flat().length).toBe(4)
				yield* importSite({ dir: fixtures, stage: 1, cutoff: after, cursors: Cursors.file(path) })
				return yield* snapshot
			})
		)
		expect(resumed).toEqual(clean)
	})
})

/** The fixtures, with the 2025-06-30 dump's two watermark posts added to `Posts.xml`. */
const watermarked = (): string => {
	const dir = mkdtempSync(join(tmpdir(), "qa-watermarked-"))
	for (const file of ["Users.xml", "PostHistory.xml"]) copyFileSync(join(fixtures, file), join(dir, file))
	const rows = [
		'  <row Id="1000000001" PostTypeId="1" CreationDate="2016-02-05T01:00:00.100" Score="1" ViewCount="100" Body="&lt;p&gt;Invented.&lt;/p&gt;" OwnerUserId="-1" LastEditorUserId="-1" Title="An invented question" Tags="&lt;espresso&gt;" AnswerCount="1" CommentCount="0" ContentLicense="CC BY-SA 4.0" />',
		'  <row Id="1000000010" PostTypeId="2" ParentId="1000000001" CreationDate="2016-02-05T01:03:15.100" Score="1" Body="&lt;p&gt;Invented.&lt;/p&gt;" OwnerUserId="-1" LastEditorUserId="-1" CommentCount="0" ContentLicense="CC BY-SA 4.0" />',
	]
	const posts = readFileSync(join(fixtures, "Posts.xml"), "utf8").replace("</posts>", `${rows.join("\n")}\n</posts>`)
	writeFileSync(join(dir, "Posts.xml"), posts)
	return dir
}

/** Stage 1's tables, with the import dying at its `n`th command. */
const dyingAfter = (n: number): ReadonlyArray<TableImporter> => {
	let calls = 0
	return importers.map((importer) => ({
		...importer,
		toCommand: (row, lookup) => {
			const command = importer.toCommand(row, lookup)
			if ("skip" in command || ++calls < n) return command
			return { ...command, run: Effect.die(new Error("killed")) }
		},
	}))
}
