/**
 * What `Verify.model` checks the company with (`test/verify.test.ts`), and the model the demo's last step breaks
 * on purpose. Nothing here needs Node: the demo runs `Verify.model` in the browser, on the memory store.
 */
import { Commands, Model, Rule } from "graph-eventstore"
import { Effect, Result } from "effect"
import { Verify } from "graph-eventstore-testing"

import { CasesAboutScan, company, Courier, makeOpenCase, openCases, queries } from "./Company.ts"
import { AssignPackage, CourierOnboarded, DepotOpened, OpenCase, PackageRegistered, ResolveCase, ScanPackage, ShiftStarted } from "./Company.ts"
import { AResolvedCaseStaysResolved, OneAssignmentPerPackage } from "./Company.ts"

/**
 * What every checked sequence starts from, written as the commands a client would run, each id from the one
 * before: a depot, a courier on a shift, and one package scanned once. The courier who scans is Amira.
 */
export const setup = Effect.gen(function* () {
	const depot = (yield* Commands.run(DepotOpened, { name: "Cairo East", city: "Cairo" })).ids.depotOpened
	const amira = (yield* Commands.run(CourierOnboarded, { depot, name: "Amira Hassan" })).ids.courierOnboarded
	const pkg = (yield* Commands.run(PackageRegistered, { ref: "PKG-20261212-0041" })).ids.packageRegistered
	const assignment = (yield* Commands.run(AssignPackage, { package: pkg, courier: amira })).ids.assignment
	const shift = (yield* Commands.run(ShiftStarted, { courier: amira, day: "2026-12-12", everySeconds: 30 })).ids.shiftStarted
	return (yield* Commands.run(ScanPackage, { assignment, shift, at: "Heliopolis hub" })).ids.scan
}).pipe(Effect.provideService(Courier, { name: "Amira" }), Effect.orDie)

/** The setup and an open case, so ResolveCase, whose input names a case, is probed too. */
export const probeSetup = Effect.gen(function* () {
	const scan = yield* setup
	yield* Commands.run(OpenCase, { about: scan, reason: "LATE" })
}).pipe(Effect.orDie)

/** The budget the model is checked with: small enough to run in a browser tab in about a second. */
export const verifyOptions = {
	setup,
	probeSetup,
	commands: { depth: 2, staleness: 1 },
	replicas: { count: 2, schedules: 4, steps: 6, seed: 1 },
	walks: { count: 8, length: 4, seed: 1 },
	orders: { histories: 4, maxEvents: 6 },
	storeLaws: { histories: 4, maxEvents: 6 },
} as const

/**
 * The company with one mistake, made on purpose for the demo's last step: `OpenCase` decided offline, while
 * `OneOpenCasePerScan` is declared to survive merges. Two desks offline can each open a case about one scan.
 */
export const OfflineCases = Model.make("Company", {
	events: company,
	commands: [
		DepotOpened,
		CourierOnboarded,
		PackageRegistered,
		AssignPackage,
		ShiftStarted,
		ScanPackage,
		makeOpenCase(true),
		ResolveCase,
	],
	queries,
	rules: [
		OneAssignmentPerPackage,
		Rule.always("OneOpenCasePerScan", {
			over: CasesAboutScan,
			forEach: "PackageScanned",
			holds: (entries) => openCases(entries).length <= 1,
			underMerge: "holds",
		}),
		AResolvedCaseStaysResolved,
	],
})

/** `Verify.model` over `model` with {@link verifyOptions}; the courier who scans in a checked sequence is Amira. */
export const verify = (model: typeof OfflineCases) =>
	Verify.model(model, verifyOptions).pipe(Effect.provideService(Courier, { name: "Amira" }))

/** {@link verify} as a promise for the demo: whether it passed, and the report either way. */
export const runVerify = async (model: typeof OfflineCases) => {
	const result = await Effect.runPromise(Effect.result(verify(model)))
	return Result.isSuccess(result)
		? { passed: true, report: result.success }
		: { passed: false, report: (result.failure as Verify.VerifyFailed).report }
}

/** The fixed model and the one with the mistake, for the demo (which imports nothing from `effect` itself). */
export { Company } from "./Company.ts"
