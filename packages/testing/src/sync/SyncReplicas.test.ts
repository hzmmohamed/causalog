/**
 * Replicas over the real sync path (V11) on the library fixture: each replica a
 * device of one hub with admission on. The same schedules converge the same
 * way and every rule is classified the same as under in-memory merging
 * (`Replicas.agree`); a hub that drops a chain it acknowledged is caught.
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit, Logger } from "effect"

import * as Replicas from "../laws/Replicas.js"
import { Library, setup } from "../test/libraryModel.js"
import { transport } from "./SyncReplicas.js"

import type { HubPort } from "./SyncReplicas.js"

/** The hub's per-fetch INFO lines, left out. */
const quiet = Effect.provide(Logger.layer([]))

const options = { setup, replicas: 3, schedules: 6, steps: 10, seed: 5 } satisfies Replicas.UnderMergeOptions

/**
 * A hub that drops the first chain holding a loan: it answers every event of
 * that chain admitted, and stores none of them.
 */
const dropsALoan = (port: HubPort): HubPort => {
	let dropped = false
	return {
		...port,
		submit: (chains) =>
			Effect.gen(function* () {
				const victim = dropped ? undefined : chains.find((chain) => chain.events.some((event) => event.tag === "BookLoaned"))
				if (victim === undefined) return yield* port.submit(chains)
				dropped = true
				const rest = chains.filter((chain) => chain !== victim)
				const answered = rest.length === 0 ? { results: [] } : yield* port.submit(rest)
				return {
					...answered,
					results: [
						...answered.results,
						{ chainId: victim.chainId, verdicts: victim.events.map((event) => ({ eventId: event.id, verdict: "admitted" as const })) },
					],
				}
			}),
	}
}

describe("SyncReplicas: the sync transport of Replicas (V11)", () => {
	it.effect("a sync step pushes to the hub and fetches from it; the replicas converge", () =>
		Effect.gen(function* () {
			const report = yield* Replicas.converge(Library, { ...options, schedules: 30, steps: 12, seed: 7, transport: transport() })
			expect(report.schedules).toHaveLength(30)
			for (const schedule of report.schedules) expect(schedule.comparison.equal).toBe(true)
			const syncs = report.schedules.flatMap((s) => s.steps).filter((step) => step._tag === "Sync" && !step.blocked)
			expect(syncs.some((step) => step._tag === "Sync" && step.applied.length > 0)).toBe(true)
			expect(syncs.every((step) => step._tag === "Sync" && step.withheld === undefined)).toBe(true)
		}).pipe(quiet)
	)

	it.effect("a child fetched from the hub before its parent parks, then applies when the parent arrives", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cluster = yield* Replicas.make(Library, { replicas: 2, setup, transport: transport() })
				const held = yield* cluster.events(0)
				const book = held.find((event) => event.tag === "BookAdded")!.id
				const member = held.find((event) => event.tag === "MemberRegistered")!.id
				const loan = yield* cluster.run(0, "LoanBook", { book, member })
				const loanId = loan.outcome._tag === "Accepted" ? loan.outcome.events[0]!.id : ""
				const ret = yield* cluster.run(0, "ReturnBook", { loan: loanId })
				const retId = ret.outcome._tag === "Accepted" ? ret.outcome.events[0]!.id : ""

				const child = yield* cluster.sync(0, 1, { ids: [retId], close: false })
				expect(child).toMatchObject({ delivered: [retId], parked: [retId], applied: [], blocked: false })
				const parent = yield* cluster.sync(0, 1, { ids: [loanId] })
				expect(parent).toMatchObject({ delivered: [loanId], parked: [], applied: [loanId, retId] })
				expect(yield* cluster.compare).toMatchObject({ equal: true, differences: [] })
			})
		).pipe(quiet)
	)

	it.effect("converge and classify give the same results under merge and sync", () =>
		Effect.gen(function* () {
			const agreement = yield* Replicas.agree(Library, ["merge", transport()], options)
			expect(agreement.transports).toEqual(["merge", "sync"])
			const [merged, synced] = agreement.merge
			expect(synced.results).toEqual(merged.results)
			expect(synced.text).toBe(merged.text)
			// Not vacuous: the fixture's rules are classified both ways.
			const classification = Object.fromEntries(synced.results.map((r) => [r.rule, r.classification]))
			expect(classification).toEqual({ OneOpenLoanPerBook: "needsCoordination", AReturnedLoanStaysReturned: "holds" })
			expect(synced.results.every((r) => r.contradiction === undefined)).toBe(true)
			expect(agreement.convergence[1].text).toBe(agreement.convergence[0].text)
		}).pipe(quiet)
	)

	it.effect("checkUnderMerge under sync passes where it passes under merge", () =>
		Effect.gen(function* () {
			const report = yield* Replicas.checkUnderMerge(Library, { ...options, transport: transport() })
			expect(report.results.map((r) => r.classification)).toEqual(["needsCoordination", "holds"])
		}).pipe(quiet)
	)

	it.effect("a hub that drops a chain it acknowledged is caught: the replicas diverge, the loan withheld", () =>
		Effect.gen(function* () {
			const exit = yield* Effect.exit(
				Replicas.agree(Library, ["merge", transport({ hub: dropsALoan })], { ...options, schedules: 3 })
			)
			expect(Exit.isFailure(exit)).toBe(true)
			if (!Exit.isFailure(exit)) return
			const error = exit.cause.reasons.find((reason) => reason._tag === "Fail")
			expect(error?._tag).toBe("Fail")
			const diverged = (error as { readonly error: Replicas.Diverged }).error
			expect(diverged._tag).toBe("Diverged")
			expect(diverged.differences.some((line) => /lacks BookLoaned .* \(withheld: the hub does not hold it/.test(line))).toBe(true)
			expect(diverged.message).toContain("withheld")
		}).pipe(quiet)
	)

	it.effect("two transports that disagree are reported as a Diverged with both answers", () =>
		Effect.gen(function* () {
			// A transport that loses nothing but delivers every sync step children first: the stores converge,
			// but the steps (what parked, what applied when) differ from in-memory merging.
			const reordering: Replicas.Transport = {
				name: "reordering",
				connect: (registry, k) =>
					Effect.map(Replicas.merge.connect(registry, k), (network) => ({
						...network,
						carry: (from, to, events) => network.carry(from, to, [...events].reverse()),
					})),
			}
			const exit = yield* Effect.exit(Replicas.agree(Library, ["merge", reordering], { ...options, schedules: 3 }))
			expect(Exit.isFailure(exit)).toBe(true)
			if (!Exit.isFailure(exit)) return
			const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail") as { readonly error: Replicas.Diverged }
			expect(failure.error.answers).toBeDefined()
			expect(Object.keys(failure.error.answers!)).toEqual(["merge", "reordering"])
			expect(failure.error.differences[0]).toMatch(/^convergence: merge has .*, reordering has /)
			expect(failure.error.message).toMatch(/the transports disagree/)
		})
	)
})
