// `Verify.model` over the company: it keeps its rules. The demo's last step runs the same check, in the browser,
// over `OfflineCases`, the company with OpenCase decided offline: two desks each open a case about one scan, and
// the merge breaks `OneOpenCasePerScan`.
import { Effect, Result } from "effect"
import { describe, expect, it } from "vitest"

import { OfflineCases, verify } from "../src/Checks.ts"
import { Company, Courier } from "../src/Company.ts"

describe("Verify.model over the company", () => {
	it("checks both models, each declaring the courier as its actor", () => {
		expect(Company.actor).toBe(Courier)
		expect(OfflineCases.actor).toBe(Courier)
	})

	it("keeps its rules", async () => {
		// `Verify.model` fails when anything fails, so this test needs no assertion after it.
		await Effect.runPromise(verify(Company))
	}, 120_000)

	it("finds the merge that breaks OneOpenCasePerScan when OpenCase runs offline", async () => {
		const result = await Effect.runPromise(Effect.result(verify(OfflineCases)))
		expect(Result.isFailure(result)).toBe(true)
		if (!Result.isFailure(result)) return
		const failure = result.failure
		const merged = failure.report.merge?.results.find((r) => r.rule === "OneOpenCasePerScan")
		expect(merged?.classification).toBe("needsCoordination")
		expect(merged?.contradiction).toBeDefined()
		expect(merged?.counterexample?._tag).toBe("TwoBranches")
		// Only the merge breaks it: on one store the requirement refuses the second case.
		const others = failure.report.merge?.results.filter((r) => r.rule !== "OneOpenCasePerScan")
		expect(others?.every((r) => r.contradiction === undefined)).toBe(true)
		expect(failure.report.rules.results.every((r) => r.verdict._tag !== "Broken")).toBe(true)
	}, 120_000)
})
