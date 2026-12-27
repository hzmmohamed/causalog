import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { runBench } from "../bench/run.ts"
import { makeNewestQuestions } from "../src/stages/1-qa/queries.ts"
import { fixtures } from "./support/store.ts"

const cutoff = "2030-01-01T00:00:00.000Z"

describe("the benchmarks", () => {
	it("the report holds every case in every mode", async () => {
		const out = mkdtempSync(join(tmpdir(), "qa-bench-"))
		const report = await Effect.runPromise(runBench({ stage: 1, store: "memory", site: fixtures, cutoff, out, runs: 3 }))
		const saved = JSON.parse(readFileSync(join(out, "memory.json"), "utf8"))
		expect(saved.rows).toHaveLength(report.cases.length * 3)
		expect(new Set(saved.rows.map((r: { mode: string }) => r.mode))).toEqual(new Set(["cold", "warm", "cached"]))
		for (const row of saved.rows) expect(row.p50).toBeGreaterThanOrEqual(0)
		expect(new Set(report.cases.map((c) => c.kind))).toEqual(new Set(["lineage", "tag", "tag + payload", "fold"]))
		expect(saved.rows.find((r: { mode: string }) => r.mode === "cached")?.cache).toBeDefined()
		expect(saved.header.import.appended).toEqual({ UserRegistered: 4, QuestionAsked: 3, AnswerPosted: 3 })
		expect(readFileSync(join(out, "README.md"), "utf8")).toContain("## memory")
	}, 60_000)

	it("a tag feed past its bound is reported, not thrown", async () => {
		const out = mkdtempSync(join(tmpdir(), "qa-bench-"))
		const report = await Effect.runPromise(
			runBench({ stage: 1, store: "memory", site: fixtures, cutoff, out, runs: 2, queries: { NewestQuestions: makeNewestQuestions(2) } })
		)
		const feed = report.rows.filter((r) => r.kind === "tag + payload")
		expect(feed.length).toBeGreaterThan(0)
		for (const row of feed) expect(row.outcome).toBe("QueryBoundExceeded")
		// The run went on: the other kinds have their timings.
		expect(report.rows.filter((r) => r.kind === "lineage").every((r) => r.outcome === "ok")).toBe(true)
	}, 60_000)
})
