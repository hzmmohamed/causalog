// The day of `src/Day.ts` on the memory store and on the key-value store, through the in-process client of
// `CompanyApi`: every call but the refused one appends, the refusal names its requirement, and the queries answer
// what the demo shows.
import { DateTime, Effect, Option, Result } from "effect"
import { Queries } from "causalog"
import { Memory } from "causalog/memory"
import { Kv, ListenableKeyValueStore } from "@causalog/kv"
import { describe, expect, it } from "vitest"

import {
	CasesAboutScan,
	CasesByDepot,
	company,
	CurrentAssignment,
	PackageTimeline,
	Scans,
} from "../src/Company.ts"
import { runCall, steps } from "../src/Day.ts"
import type { Ids } from "../src/Day.ts"

const day = Effect.gen(function* () {
	const ids: Record<string, string> = {}
	const outcomes: Array<{ readonly command: string; readonly refused?: string }> = []
	const openAtDepot: Array<number> = []
	for (const step of steps) {
		for (const call of step.calls) {
			const result = yield* Effect.result(runCall(call, ids as Ids))
			if (Result.isSuccess(result)) {
				if (call.saveAs !== undefined) ids[call.saveAs] = Object.values(result.success.ids)[0]!
				outcomes.push({ command: call.command })
			} else {
				outcomes.push({ command: call.command, refused: (result.failure as { errorTypeName?: string }).errorTypeName })
			}
		}
		const cases = yield* Queries.run(CasesByDepot, { depot: ids["depot"] as never })
		openAtDepot.push(cases.value.length)
	}
	const pkg = ids["pkg41"] as never
	return {
		ids,
		outcomes,
		openAtDepot,
		assignment: (yield* Queries.run(CurrentAssignment, { pkg })).value,
		scans: (yield* Queries.run(Scans, { pkg })).value,
		timeline: (yield* Queries.run(PackageTimeline, { pkg })).value,
		casesAboutHub: (yield* Queries.run(CasesAboutScan, { scan: ids["scanHub"] as never })).value,
	}
})

/** The stores the day runs on, each fresh per run. */
const stores = [
	{ name: "the memory store", run: () => Effect.runPromise(day.pipe(Effect.provide(Memory.layer(company)))) },
	{
		name: "the key-value store",
		run: () =>
			Effect.runPromise(day.pipe(Effect.provide(Kv.layer(company, { store: ListenableKeyValueStore.memory() })))),
	},
] as const

/**
 * The day's event ids, as the registry built with the `.add` chain gave them before `Registry.define` (PR101).
 * Ids are content addresses: a registry that builds the same tags with the same identity modes gives the same ids.
 */
const dayIds = {
	depot: "bciqprzphj2mfphjctak3mwvetz7m42qldhne5cgrsexyodarrlkxgnq",
	amira: "bciqhjg4qapu3shdildod4dqprecfcy37sug7fz2yi5oycrauqqtxqqi",
	youssef: "bciqhmowe3q6wy7hlwt3qqa7vxi3itiv4i6427nkmvdy3d7w5o52s3ka",
	pkg41: "bciqiabzygajrfiwncjnmzpkczyccqjmajimjsv2cwidvehtf6flapeq",
	pkg42: "bciqkui4suidqrdlyimtd6ackukb2bwgkkyahah2jv6j4neowe673oqa",
	assign41: "bciql5hkcdyuzu6gouiyumge5zvfziaqqpi6sdxcbyyzly3sxxjhgvky",
	assign42: "bciqbdwm67yacv6ltqnfuvcztdald2r5wn22tgqyclneyksffhav5yuq",
	shift: "bciqbzyb3r53lkzoinphp6lgw3pluborjdum44u56fiwdfwetehzm45y",
	scanDepot: "bciqiagdmhli62k22uwnsx4piwereajgfb4qjik3awhch74fzkvlipgi",
	scanHub: "bciqjpjq5oan2acnyx32adwrg2ff5onc4mcqk62ot6qhmfgfbhioxzfa",
	case: "bciqniuzku3xjvys2kcmdbalqmkjpjplbiink6m5wc77x6ow7eecoeoy",
	resolution: "bciqhhxoqzb7jok5p7xtwl55gpgbcbbi7gia7t3ptubzrgwipmg2bx4y",
}

describe.each(stores)("a day at Cairo East, on $name", ({ run }) => {
	it("runs every step, refuses the second assignment, and the queries follow", async () => {
		const result = await run()

		expect(result.outcomes.filter((o) => o.refused !== undefined)).toEqual([
			{ command: "AssignPackage", refused: "PackageAlreadyAssigned" },
		])
		expect(result.outcomes).toHaveLength(13)
		expect(result.ids).toEqual(dayIds)
		// One open case after step 5, until step 7 resolves it.
		expect(result.openAtDepot).toEqual([0, 0, 0, 0, 1, 1, 0])

		expect(result.assignment).toEqual({
			assignments: 1,
			assignment: Option.some(result.ids["assign41"]),
			courier: Option.some(result.ids["amira"]),
		})
		expect(result.scans).toEqual([
			{ id: result.ids["scanDepot"], at: "Cairo East depot", by: "Amira" },
			{ id: result.ids["scanHub"], at: "Heliopolis hub", by: "Amira" },
		])
		expect(result.timeline.map((entry) => [DateTime.formatIso(DateTime.makeUnsafe(entry.occurredAt)).slice(11, 16), entry.kind])).toEqual([
			["07:30", "registered"],
			["07:55", "assigned"],
			["08:12", "scanned"],
			["10:47", "scanned"],
			["11:02", "caseOpened"],
			["11:45", "caseResolved"],
		])
		expect(result.casesAboutHub).toEqual([])
	})

	it("gives the same ids on every run: they are content addresses", async () => {
		const [first, second] = await Promise.all([run(), run()])
		expect(second.ids).toEqual(first.ids)
	})
})
