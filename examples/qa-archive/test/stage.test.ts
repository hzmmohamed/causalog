import { existsSync, mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Model, Registry } from "causalog"
import { Effect, Exit } from "effect"
import { describe, expect, it } from "vitest"
import { PgClient } from "@effect/sql-pg"
import { RunRefused, runStage, targetOf } from "../src/run/Run.ts"
import { pgClient } from "../src/run/Stores.ts"
import { domains } from "../src/stages/1-qa/events.ts"
import { fixtures } from "./support/store.ts"

const pgUrl = process.env["GES_PG_URL"]
const cutoff = "2030-01-01T00:00:00.000Z"
const dataDir = () => mkdtempSync(join(tmpdir(), "qa-stage-"))

/** A stage 2 for this test only: it drops `AnswerPosted`, which the gate refuses. */
const droppingAnswers = () =>
	Model.make("QaArchive", {
		events: Registry.define({ Community: domains.Community, Asking: { QuestionAsked: domains.Asking.QuestionAsked } }),
		commands: [],
		queries: [],
		rules: [],
	})

describe("the stage runner", () => {
	describe.skipIf(pgUrl === undefined)("on Postgres", () => {
		it("stage 1 runs over an empty Postgres store and writes its manifest", async () => {
			const data = dataDir()
			const outcome = await Effect.runPromise(
				runStage({ stage: 1, site: fixtures, store: "postgres", cutoff, fresh: true, dataDir: data, pgUrl: pgUrl!, tableName: "qa_events_test" })
			)
			expect(outcome.report.appended).toEqual({ UserRegistered: 4, QuestionAsked: 3, AnswerPosted: 3 })
			const manifest = JSON.parse(readFileSync(join(data, `${targetOf("postgres", { pgUrl: pgUrl!, tableName: "qa_events_test" })}.manifest.json`), "utf8"))
			expect(Object.keys(manifest.registry.description)).toContain("AnswerPosted")
			// Run again: the gate reads the manifest, and the import appends nothing new.
			const again = await Effect.runPromise(runStage({ stage: 1, site: fixtures, store: "postgres", cutoff, dataDir: data, pgUrl: pgUrl!, tableName: "qa_events_test" }))
			expect(again.report.appended).toEqual({})
		}, 60_000)

		it("two Postgres targets keep their own cursors and manifests", async () => {
			const data = dataDir()
			// The other database starts empty, as a new Neon project does.
			await Effect.runPromise(
				Effect.gen(function* () {
					const sql = yield* PgClient.PgClient
					const tables = yield* sql<{ name: string }>`SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' AND tablename LIKE 'qa_events_test_b%'`
					for (const { name } of tables) yield* sql`DROP TABLE IF EXISTS ${sql(name)} CASCADE`
				}).pipe(Effect.provide(pgClient(pgUrl!)))
			)
			const local = await Effect.runPromise(runStage({ stage: 1, site: fixtures, store: "postgres", cutoff, fresh: true, dataDir: data, pgUrl: pgUrl!, tableName: "qa_events_test" }))
			expect(local.report.appended["QuestionAsked"]).toBe(3)
			// The README's second import, into another database: here another table.
			const other = await Effect.runPromise(runStage({ stage: 1, site: fixtures, store: "postgres", cutoff, dataDir: data, pgUrl: pgUrl!, tableName: "qa_events_test_b" }))
			expect(other.report.appended).toEqual({ UserRegistered: 4, QuestionAsked: 3, AnswerPosted: 3 })
			const resumed = await Effect.runPromise(runStage({ stage: 1, site: fixtures, store: "postgres", cutoff, dataDir: data, pgUrl: pgUrl!, tableName: "qa_events_test_b" }))
			expect(resumed.report.appended).toEqual({})
		}, 60_000)

		it("a store emptied outside the runner is imported again, not passed over", async () => {
			const data = dataDir()
			await Effect.runPromise(runStage({ stage: 1, site: fixtures, store: "postgres", cutoff, fresh: true, dataDir: data, pgUrl: pgUrl!, tableName: "qa_events_test" }))
			await Effect.runPromise(
				Effect.gen(function* () {
					const sql = yield* PgClient.PgClient
					yield* sql`DELETE FROM qa_events_test`
				}).pipe(Effect.provide(pgClient(pgUrl!)))
			)
			const again = await Effect.runPromise(runStage({ stage: 1, site: fixtures, store: "postgres", cutoff, dataDir: data, pgUrl: pgUrl!, tableName: "qa_events_test" }))
			expect(again.report.appended).toEqual({ UserRegistered: 4, QuestionAsked: 3, AnswerPosted: 3 })
			expect(again.count).toBe(10)
		}, 60_000)
	})

	it("a stage whose registry removes a tag is refused before anything runs", async () => {
		const data = dataDir()
		const first = await Effect.runPromise(runStage({ stage: 1, site: fixtures, store: "sqlite", cutoff, dataDir: data }))
		expect(first.count).toBe(10)
		const refused = await Effect.runPromiseExit(runStage({ stage: 2, site: fixtures, store: "sqlite", cutoff, dataDir: data, model: droppingAnswers() }))
		expect(Exit.isFailure(refused)).toBe(true)
		const error = Exit.isFailure(refused) ? refused.cause.reasons[0] : undefined
		const failure = error?._tag === "Fail" ? error.error : undefined
		expect(failure).toBeInstanceOf(RunRefused)
		expect((failure as RunRefused).findings.map((f) => f._tag)).toContain("RegistryIncompatible")
		const after = await Effect.runPromise(runStage({ stage: 1, site: fixtures, store: "sqlite", cutoff, dataDir: data, countOnly: true }))
		expect(after.count).toBe(10)
	}, 60_000)

	it("sqlite runs fresh", async () => {
		const data = dataDir()
		await Effect.runPromise(runStage({ stage: 1, site: fixtures, store: "sqlite", cutoff: "2016-02-02T00:00:00.000Z", dataDir: data }))
		const second = await Effect.runPromise(runStage({ stage: 1, site: fixtures, store: "sqlite", cutoff, dataDir: data }))
		// Fresh: everything up to the cutoff is imported again, into an empty file.
		expect(second.report.appended).toEqual({ UserRegistered: 4, QuestionAsked: 3, AnswerPosted: 3 })
		expect(existsSync(join(data, "sqlite.db"))).toBe(true)
		expect(second.count).toBe(10)
	}, 60_000)
})
