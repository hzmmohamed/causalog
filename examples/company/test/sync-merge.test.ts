// The company's rules under merge through the real sync path (V11): each replica a device of one hub with
// admission on (`SyncReplicas.transport()` of `@causalog/testing/sync`). The results equal in-memory merging's,
// for the company and for the model with OpenCase decided offline; with the company's own registry, whose tags
// are all the hub's, admission refuses what a device writes, and the divergence says so.
import { Actor } from "causalog"
import { Effect, Exit, Logger } from "effect"
import { Verify } from "@causalog/testing"
import { Replicas } from "@causalog/testing/internal"
import { SyncReplicas } from "@causalog/testing/sync"
import { describe, expect, it } from "vitest"

import { OfflineCases, setup, verifyOptions } from "../src/Checks.ts"
import { Company, courier } from "../src/Company.ts"

const options = {
	setup,
	replicas: verifyOptions.replicas.count,
	schedules: verifyOptions.replicas.schedules,
	steps: verifyOptions.replicas.steps,
	seed: verifyOptions.replicas.seed,
} as const

/** As Amira, with the hub's per-fetch INFO lines left out. */
const run = <A, E>(effect: Effect.Effect<A, E>) =>
	Effect.runPromise(Effect.exit(effect.pipe(Actor.provide(courier("Amira")), Effect.provide(Logger.layer([])))))

describe("the company's rules under merge, in memory and through the hub", () => {
	it("are classified the same under both transports", async () => {
		const exit = await run(Replicas.agree(Company, ["merge", SyncReplicas.transport()], options))
		if (Exit.isFailure(exit)) throw new Error(String(exit.cause))
		const [merged, synced] = exit.value.merge
		expect(synced.results).toEqual(merged.results)
		expect(synced.text).toBe(merged.text)
		expect(synced.results.every((r) => r.contradiction === undefined)).toBe(true)
		// Not vacuous: the search breaks OneOpenCasePerScan under both (OpenCase online: one store refuses the second
		// case, so the declaration needsCoordination is kept); within this budget no merge breaks the assignment rule.
		expect(Object.fromEntries(synced.results.map((r) => [r.rule, r.classification]))).toEqual({
			OneAssignmentPerPackage: "holds",
			OneOpenCasePerScan: "needsCoordination",
			AResolvedCaseStaysResolved: "holds",
		})
	}, 120_000)

	it("find the same merge breaking OneOpenCasePerScan when OpenCase runs offline", async () => {
		const exit = await run(Replicas.agree(OfflineCases, ["merge", SyncReplicas.transport()], options))
		if (Exit.isFailure(exit)) throw new Error(String(exit.cause))
		const synced = exit.value.merge[1].results.find((r) => r.rule === "OneOpenCasePerScan")
		expect(synced?.classification).toBe("needsCoordination")
		expect(synced?.counterexample?._tag).toBe("TwoBranches")
		expect(synced?.contradiction).toBeDefined()
	}, 120_000)

	it("Verify.model passes with the sync transport", async () => {
		const exit = await run(
			Verify.model(Company, { ...verifyOptions, replicas: { ...verifyOptions.replicas, transport: SyncReplicas.transport() } })
		)
		if (Exit.isFailure(exit)) throw new Error(String(exit.cause))
		expect(exit.value.report.passed).toBe(true)
	}, 120_000)

	it("with the registry as declared, admission refuses the hub's tags and the divergence names the refusal", async () => {
		const exit = await run(Replicas.converge(Company, { ...options, transport: SyncReplicas.transport({ devicesMayWrite: "as declared" }) }))
		expect(Exit.isFailure(exit)).toBe(true)
		if (!Exit.isFailure(exit)) return
		const diverged = exit.cause.reasons.flatMap((reason) => (reason._tag === "Fail" ? [reason.error] : []))[0]
		expect(diverged?._tag).toBe("Diverged")
		expect(diverged?.differences.some((line) => line.includes("(withheld: refused by the hub: "))).toBe(true)
	}, 120_000)
})
