// QL02's spike, kept by QL03a: the company's query folds as reducers (`docs/architecture/reducers.md` §7.3), checked
// on generated histories (V01's generator, the memory store) against the list folds `Company.ts` declared before
// QL03a (copied below as the baseline), and `Queries.run` of `Company.ts`'s reducer queries against both.
//
// For every history and every parameter value a query can take in it:
//
// - on at least 500 histories per query, the reducer form's answer equals today's answer, after the shape mapping of §7.3 (`expected` per query);
// - the reducer form's answer, and its witness, are the same in every arrival order V02 gives (every order up to
//   5 seen events, seeded samples and the adversarial ones beyond), folded one event at a time with `add`, and in
//   batchings of each order, each batch folded from `empty` and the states merged with `combine` (in order and
//   reversed). Semilattices are also given every event twice (a duplicate delivery).
//
// Histories carry late events: about a third of the events claim an `occurredAt` up to four seconds earlier than
// their logical time, so a child may claim to be older than its parent (nothing refuses that: §5.4), and arrival
// orders deliver older events after newer ones.
//
// The triples are read from the folds with the internal entry's `tripleOf`.
import { DateTime, Effect, Option, Stream } from "effect"
import * as fc from "fast-check"
import { EventStore, Model, Queries, ReducerValueNotInteger } from "graph-eventstore"
import type { AnswerOfReducer, Fold, StoredEvent } from "graph-eventstore"
import { compareCodePoints, foldKit, runBatched, stateOf, tripleOf } from "graph-eventstore/internal"
import type { Triple } from "graph-eventstore/internal"
import { Memory } from "graph-eventstore/memory"
import { History, Orders } from "graph-eventstore-testing/laws"
import { beforeAll, describe, expect, it } from "vitest"

import { CaseResolution, CasesAboutScan, CasesByDepot, company, CurrentAssignment, PackageTimeline } from "../src/Company.ts"

type Company = typeof company
type Ev<T extends keyof Company["events"] & string = keyof Company["events"] & string> = StoredEvent<Company, T>

/** Generated histories; each query is checked on at least `PER_QUERY` of them (those holding a parameter value). */
const HISTORIES = 2000
const PER_QUERY = 500
const SEED = 20261213

// ============================================================================
// The reducer forms (§7.3), and the list folds they replaced
// ============================================================================

/** The kit's triples and engines, under the names the spike used. */
const R = {
	reducerKit: <E>() => foldKit<E>(),
	triple: <A>(fold: Fold<A, never>): Triple<A> => tripleOf(fold as never) as Triple<A>,
	stateOf,
	runBatched,
	compareCodePoints,
	run: <A>(triple: Triple<A>, events: Iterable<Ev>, ctx: { readonly lookup?: (id: string) => Ev | undefined } = {}): A =>
		triple.answer(stateOf(triple, events, ctx)),
}

/** A case event, as the list folds gave it: an opening, or the resolution of a case. */
type CaseEntry = { readonly opened: string } | { readonly resolved: string }

/** The cases still open in a list of case entries (what the callers computed before QL03a). */
const openCases = (entries: ReadonlyArray<CaseEntry>): ReadonlyArray<string> => {
	const resolved = new Set(entries.flatMap((entry) => ("resolved" in entry ? [entry.resolved] : [])))
	return entries.flatMap((entry) => ("opened" in entry && !resolved.has(entry.opened) ? [entry.opened] : []))
}

const baseline = Model.kit(company)
const CurrentAssignmentList = baseline.Query.make("CurrentAssignment", {
	description: "Who a package is assigned to.",
	params: { pkg: baseline.Id("PackageRegistered") },
	sources: (p) => baseline.Filter.tag("PackageAssigned").tracesTo(p.pkg, { via: "package" }),
	fold: (f) => f.list((assignment) => ({ id: assignment.id, courier: assignment.parents.courier })),
})
const CasesAboutScanList = baseline.Query.make("CasesAboutScan", {
	description: "The cases opened about a scan.",
	params: { scan: baseline.Id("PackageScanned") },
	sources: (p) =>
		baseline.Filter.or(
			baseline.Filter.tag("CaseOpened").tracesTo(p.scan, { via: "about" }),
			baseline.Filter.tag("CaseResolved").tracesTo(p.scan, { via: "case.about" })
		),
	fold: (f) =>
		f.list((event): CaseEntry => (event.tag === "CaseOpened" ? { opened: event.id } : { resolved: event.parents.case })),
})
const CasesByDepotList = baseline.Query.make("CasesByDepot", {
	description: "The cases about a depot's scans.",
	params: { depot: baseline.Id("DepotOpened") },
	sources: ({ depot }) =>
		baseline.Filter.or(
			baseline.Filter.tag("CaseOpened").tracesTo(depot, { via: "about.shift.courier.depot" }),
			baseline.Filter.tag("CaseResolved").tracesTo(depot, { via: "case.about.shift.courier.depot" })
		),
	fold: (f) =>
		f.list((event): CaseEntry => (event.tag === "CaseOpened" ? { opened: event.id } : { resolved: event.parents.case })),
})

/** CurrentAssignment: how many assignments, and the latest one and its courier (`Company.ts`'s fold). */
const CurrentAssignmentF = CurrentAssignment.fold
const CurrentAssignmentR = R.triple(CurrentAssignmentF)

const cases = R.reducerKit<Ev<"CaseOpened" | "CaseResolved">>()
/** CasesAboutScan and CasesByDepot: the open cases, an anti-join. */
const OpenCasesF = cases.set("CaseOpened", "id").exclude("CaseResolved", "case")
const OpenCasesR = R.triple(OpenCasesF)

/** CaseResolution: as before, `exists()`. */
const CaseResolutionF = CaseResolution.fold
const CaseResolutionR = R.triple(CaseResolutionF)

/** Not a company query: the open cases per package, over every case event, to exercise `groupBy`. */
const perPackage = cases.all({
	open: cases.set("CaseOpened", "id").exclude("CaseResolved", "case"),
	opened: cases.count("CaseOpened"),
	lastReason: cases.latest("CaseOpened", "payload.reason"),
})
const OpenCasesByPackageR = R.triple(cases.groupBy(
	"PackageRegistered",
	{ CaseOpened: "about.assignment.package", CaseResolved: "case.about.assignment.package" },
	perPackage
))
/** The same, with the revoker given no path: the note's §2.2 says a revoker needs none. */
const OpenCasesByPackageNoRevokerPathR = R.triple(cases.groupBy(
	"PackageRegistered",
	{ CaseOpened: "about.assignment.package" },
	perPackage
))

// Compile-time: the answers are typed by the selected fields.
type Expect<T extends true> = T
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
export type _TypeChecks = [
	Expect<Same<AnswerOfReducer<typeof CaseResolutionF>, boolean>>,
	Expect<Same<AnswerOfReducer<typeof OpenCasesF>, ReadonlyArray<Ev<"CaseOpened">["id"]>>>,
	Expect<
		Same<
			AnswerOfReducer<typeof CurrentAssignmentF>,
			{
				readonly assignments: number
				readonly assignment: Option.Option<Ev<"PackageAssigned">["id"]>
				readonly courier: Option.Option<Ev<"PackageAssigned">["parents"]["courier"]>
			}
		>
	>,
]

// ============================================================================
// Histories
// ============================================================================

const { Filter } = Model.kit(company)
const allTags = Object.keys(company.events) as Array<keyof Company["events"] & string>

interface Realised {
	readonly plan: History.HistoryPlan
	/** Plan index → event id. */
	readonly ids: ReadonlyArray<string>
	readonly byId: ReadonlyMap<string, Ev>
	/** Every event, by plan index. */
	readonly events: ReadonlyArray<Ev>
	/** Answers and source events per query and parameter value, read from the store. */
	readonly runs: ReadonlyArray<QueryRun>
	/** Whether some event claims an `occurredAt` before one of its parents'. */
	readonly late: boolean
}

interface QueryRun {
	readonly query: string
	readonly params: unknown
	/** The baseline's answer (the list fold before QL03a, or the query itself when it did not change). */
	readonly value: unknown
	/** `Company.ts`'s query's answer, through `Queries.run`. */
	readonly reducer: unknown
	readonly sources: ReadonlyArray<Ev>
}

/** A third of the events (by the skew array) claim to be up to four seconds older than their logical time. */
const skewed = (plan: History.HistoryPlan, skew: ReadonlyArray<number>): History.HistoryPlan => ({
	events: plan.events.map((event, i) => {
		const s = skew[i % Math.max(1, skew.length)] ?? 0
		return s % 3 === 0 ? { ...event, time: event.time - (s % 5) } : event
	}),
})

/** The company's queries, with the parameter values a history offers each. */
const queryRuns = [
	{ query: CurrentAssignmentList, current: CurrentAssignment, tag: "PackageRegistered", param: "pkg" },
	{ query: PackageTimeline, current: PackageTimeline, tag: "PackageRegistered", param: "pkg" },
	{ query: CasesAboutScanList, current: CasesAboutScan, tag: "PackageScanned", param: "scan" },
	{ query: CasesByDepotList, current: CasesByDepot, tag: "DepotOpened", param: "depot" },
	{ query: CaseResolution, current: CaseResolution, tag: "CaseOpened", param: "case" },
] as const

const realise = (plan: History.HistoryPlan): Realised =>
	Effect.runSync(
		Effect.gen(function* () {
			const store = yield* EventStore
			const ids = yield* History.append(History.realise(company, plan))
			const all = Array.from(yield* Stream.runCollect(yield* store.query(Filter.tag(allTags)))) as Array<Ev>
			const byId = new Map(all.map((e) => [e.id as string, e]))
			const events = ids.map((id) => byId.get(id) as Ev)
			const runs: Array<QueryRun> = []
			for (const { query, current, tag, param } of queryRuns) {
				for (const event of events) {
					if (event.tag !== tag) continue
					const params = { [param]: event.id } as never
					const value = (yield* Queries.run(query as never, params)).value
					const reducer = (yield* Queries.run(current as never, params)).value
					const read = yield* store.query((query.sources as (p: unknown) => never)(params))
					const sources = Array.from(yield* Stream.runCollect(read)) as Array<Ev>
					runs.push({ query: query.name, params, value, reducer, sources })
				}
			}
			const at = (e: Ev) => DateTime.toEpochMillis(e.occurredAt)
			const late = plan.events.some((p, i) =>
				Object.values(p.parents).some((parent) => at(events[i]) < at(events[parent]))
			)
			return { plan, ids, byId, events, runs, late }
		}).pipe(Effect.provide(Memory.layer(company)), Effect.orDie) as Effect.Effect<Realised>
	)

let histories: ReadonlyArray<Realised> = []

beforeAll(() => {
	const accepted = History.accepted(company, { maxEvents: 40, maxRootsPerTag: 2, sharing: 0.7 }).arbitrary
	const plans = fc.sample(
		fc.tuple(accepted, fc.array(fc.nat({ max: 29 }), { minLength: 1, maxLength: 18 })).map(([plan, skew]) => skewed(plan, skew)),
		{ numRuns: HISTORIES, seed: SEED }
	)
	histories = plans.map(realise)
}, 300_000)

// ============================================================================
// The incremental claim: any order, any batching, `add` and `combine`
// ============================================================================

/** Option as `{ some }` or `null`, DateTime as ISO, so answers compare as JSON. */
const plain = (value: unknown): unknown => {
	if (Option.isOption(value)) return Option.isSome(value) ? { some: plain(value.value) } : null
	if (DateTime.isDateTime(value)) return DateTime.formatIso(value)
	if (Array.isArray(value)) return value.map(plain)
	if (typeof value === "object" && value !== null)
		return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plain(v)]))
	return value
}
const same = (a: unknown, b: unknown): boolean => JSON.stringify(plain(a)) === JSON.stringify(plain(b))

/** The seen events as a DAG of their own: parents are the seen ancestors (the order causality induces). */
const projected = (h: Realised, seen: ReadonlyArray<number>): Orders.Dag => {
	const ancestors = (i: number): ReadonlySet<string> => new Set(h.events[i].ancestors)
	return {
		events: seen.map((i) => ({
			parents: Object.fromEntries(
				seen.flatMap((j, k) => (ancestors(i).has(h.ids[j]) ? [[`a${k}`, k]] : []))
			),
			time: h.plan.events[i].time,
		})),
	}
}

/** A small seeded generator (mulberry32). */
const random = (seed: number): (() => number) => {
	let state = seed >>> 0
	return () => {
		state = (state + 0x6d2b79f5) >>> 0
		let t = state
		t = Math.imul(t ^ (t >>> 15), t | 1)
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296
	}
}

/** Every batching of an order up to 4 events (`Orders.batchings`), else 6 seeded ones. */
const batchingsOf = (order: Orders.Order, seed: number): ReadonlyArray<Orders.Batching> => {
	if (order.length <= 4) return [...Orders.batchings(order)]
	const next = random(seed)
	return Array.from({ length: 6 }, () => {
		const batches: Array<Array<number>> = [[order[0]]]
		for (let g = 1; g < order.length; g++) {
			if (next() < 0.5) batches.push([order[g]])
			else batches[batches.length - 1].push(order[g])
		}
		return batches
	})
}

interface Coverage {
	checks: number
	orders: number
	folds: number
	exhaustive: number
}

const coverage = (): Coverage => ({ checks: 0, orders: 0, folds: 0, exhaustive: 0 })

/**
 * Checks that `reducer` answers `expected` over `sources` in every order and batching (and, for a semilattice,
 * with every event delivered twice), with the same witness every time. Throws with the order on a difference.
 */
const checkIncremental = <A>(
	name: string,
	reducer: Triple<A>,
	h: Realised,
	sources: ReadonlyArray<Ev>,
	expected: unknown,
	cov: Coverage
): void => {
	const ctx = { lookup: (id: string) => h.byId.get(id) }
	const index = new Map(h.ids.map((id, i) => [id, i]))
	const seen = sources.map((e) => index.get(e.id) as number).sort((a, b) => a - b)
	const local = projected(h, seen)
	const seenEvents = seen.map((i) => h.events[i])
	const { orders, coverage: c } = Orders.choose(local, { exhaustiveUpTo: 5, samples: 24, seed: SEED })
	cov.checks++
	if (c._tag === "Exhaustive") cov.exhaustive++
	const baseline = R.stateOf(reducer, seenEvents, ctx)
	const witness = JSON.stringify(reducer.witness(baseline))
	const fail = (how: string, sequence: unknown) => {
		throw new Error(`${name}: ${how} ${JSON.stringify(sequence)} gives a different answer or witness than expected`)
	}
	for (const [o, order] of orders.entries()) {
		cov.orders++
		const sequence = order.map((k) => seenEvents[k])
		const state = R.stateOf(reducer, sequence, ctx)
		cov.folds++
		if (!same(reducer.answer(state), expected) || JSON.stringify(reducer.witness(state)) !== witness) fail("order", order)
		for (const batching of batchingsOf(order, SEED + o)) {
			const batches = batching.map((batch) => batch.map((k) => seenEvents[k]))
			for (const merged of [batches, [...batches].reverse()]) {
				cov.folds++
				const states = merged.map((batch) => R.stateOf(reducer, batch, ctx))
				const combined = states.reduce(reducer.combine, reducer.empty)
				if (!same(reducer.answer(combined), expected) || JSON.stringify(reducer.witness(combined)) !== witness)
					fail("batching", batching)
			}
			if (reducer.semilattice) {
				cov.folds++
				const twice = R.runBatched(reducer, [...batches, sequence], ctx)
				if (!same(twice, expected)) fail("duplicate delivery of", batching)
			}
		}
	}
}

const runsOf = (query: string): ReadonlyArray<{ readonly h: Realised; readonly run: QueryRun }> =>
	histories.flatMap((h) => h.runs.filter((run) => run.query === query).map((run) => ({ h, run })))

/** How many distinct histories a query was checked on. */
const historiesOf = (query: string): number => new Set(runsOf(query).map(({ h }) => h)).size

const sortedIds = (ids: ReadonlyArray<string>): ReadonlyArray<string> => [...ids].sort(R.compareCodePoints)

// ============================================================================
// The properties
// ============================================================================

describe("QL02: the company's folds as reducers", () => {
	it("generates the histories, with late events", () => {
		expect(histories.length).toBe(HISTORIES)
		const late = histories.filter((h) => h.late).length
		const withCases = histories.filter((h) => h.events.some((e) => e.tag === "CaseResolved")).length
		console.log(`QL02: ${HISTORIES} histories, ${late} with a child older than its parent, ${withCases} with a resolved case`)
		expect(late).toBeGreaterThan(HISTORIES / 10)
		expect(withCases).toBeGreaterThan(HISTORIES / 10)
	})

	it("CurrentAssignment: all({ assignments: count(), assignment: latest(PackageAssigned, id), courier: latest(PackageAssigned, parents.courier) })", () => {
		const cov = coverage()
		let twoOrMore = 0
		for (const { h, run } of runsOf("CurrentAssignment")) {
			const list = run.value as ReadonlyArray<{ readonly id: string; readonly courier: string }>
			if (list.length > 1) twoOrMore++
			// §7.3's mapping: the count is the list's length, the courier the last one's (the list is in stamp order).
			const expected = {
				assignments: list.length,
				assignment: list.length === 0 ? Option.none() : Option.some(list[list.length - 1].id),
				courier: list.length === 0 ? Option.none() : Option.some(list[list.length - 1].courier),
			}
			expect(same(R.run(CurrentAssignmentR, run.sources), expected)).toBe(true)
			expect(same(run.reducer, expected)).toBe(true)
			checkIncremental("CurrentAssignment", CurrentAssignmentR, h, run.sources, expected, cov)
		}
		console.log(`QL02 CurrentAssignment: ${historiesOf("CurrentAssignment")} histories, ${JSON.stringify(cov)}, ${twoOrMore} with two or more assignments`)
		expect(historiesOf("CurrentAssignment")).toBeGreaterThanOrEqual(PER_QUERY)
		expect(twoOrMore).toBeGreaterThan(0)
	}, 300_000)

	for (const query of ["CasesAboutScan", "CasesByDepot"] as const) {
		it(`${query}: set(CaseOpened, id).exclude(CaseResolved, case)`, () => {
			const cov = coverage()
			let open = 0
			let resolved = 0
			for (const { h, run } of runsOf(query)) {
				const entries = run.value as ReadonlyArray<CaseEntry>
				// §7.3's mapping: the callers read `openCases(entries)`; the set is sorted by code point (§3.3).
				const expected = sortedIds(openCases(entries))
				if (expected.length > 0) open++
				if (entries.some((entry) => "resolved" in entry)) resolved++
				expect(same(R.run(OpenCasesR, run.sources), expected)).toBe(true)
				expect(same(run.reducer, expected)).toBe(true)
				checkIncremental(query, OpenCasesR, h, run.sources, expected, cov)
				// The witness names every resolved case and its resolution.
				const witness = OpenCasesR.witness(R.stateOf(OpenCasesR, run.sources))
				expect(witness._tag).toBe("Excluded")
				if (witness._tag === "Excluded") {
					const resolvedCases = new Set(entries.flatMap((entry) => ("resolved" in entry ? [entry.resolved] : [])))
					expect(new Set(witness.excluded.map((x) => x.id))).toEqual(
						new Set(entries.flatMap((entry) => ("opened" in entry && resolvedCases.has(entry.opened) ? [entry.opened] : [])))
					)
				}
			}
			console.log(`QL02 ${query}: ${historiesOf(query)} histories, ${JSON.stringify(cov)}, ${open} with an open case, ${resolved} with a resolution`)
			expect(historiesOf(query)).toBeGreaterThanOrEqual(PER_QUERY)
			expect(open).toBeGreaterThan(0)
			expect(resolved).toBeGreaterThan(0)
		}, 300_000)
	}

	it("CaseResolution: exists(), as today", () => {
		const cov = coverage()
		for (const { h, run } of runsOf("CaseResolution")) {
			expect(R.run(CaseResolutionR, run.sources)).toBe(run.value)
			checkIncremental("CaseResolution", CaseResolutionR, h, run.sources, run.value, cov)
		}
		const resolvedCount = runsOf("CaseResolution").filter(({ run }) => run.value === true).length
		console.log(`QL02 CaseResolution: ${historiesOf("CaseResolution")} histories, ${JSON.stringify(cov)}, ${resolvedCount} resolved`)
		expect(historiesOf("CaseResolution")).toBeGreaterThanOrEqual(PER_QUERY)
		expect(resolvedCount).toBeGreaterThan(0)
	}, 300_000)

	it("groupBy: the open cases per package, against PackageTimeline", () => {
		const cov = coverage()
		let keys = 0
		let revoked = 0
		for (const h of histories) {
			// Each stored event once: two plan events recording one fact (`oneFactPer`) are one event.
			const sources = [...h.byId.values()].filter((e) => e.tag === "CaseOpened" || e.tag === "CaseResolved")
			// Expected, from each package's timeline: the packages with a case event, and their open cases.
			const expected: Record<string, unknown> = {}
			for (const run of h.runs.filter((r) => r.query === "PackageTimeline")) {
				const lines = run.value as ReadonlyArray<{ readonly kind: string; readonly id: string; readonly case?: string; readonly reason?: string }>
				const opened = lines.filter((l) => l.kind === "caseOpened")
				const entries = lines.flatMap((l): Array<CaseEntry> =>
					l.kind === "caseOpened" ? [{ opened: l.id }] : l.kind === "caseResolved" ? [{ resolved: l.case as string }] : []
				)
				if (entries.length === 0) continue
				expected[(run.params as { readonly pkg: string }).pkg] = {
					open: sortedIds(openCases(entries)),
					opened: opened.length,
					lastReason: opened.length === 0 ? Option.none() : Option.some(opened[opened.length - 1].reason),
				}
			}
			const ordered = Object.fromEntries(Object.keys(expected).sort(R.compareCodePoints).map((k) => [k, expected[k]]))
			keys += Object.keys(ordered).length
			revoked += Object.values(ordered).filter((v) => {
				const g = v as { readonly open: ReadonlyArray<string>; readonly opened: number }
				return g.open.length < g.opened
			}).length
			const ctx = { lookup: (id: string) => h.byId.get(id) }
			expect(same(R.run(OpenCasesByPackageR, sources, ctx), ordered)).toBe(true)
			checkIncremental("OpenCasesByPackage", OpenCasesByPackageR, h, sources, ordered, cov)
			// A revoker with no path still revokes (changed by QL02); the packages are those with an opening.
			const withOpening = Object.fromEntries(
				Object.entries(ordered).filter(([, v]) => (v as { readonly opened: number }).opened > 0)
			)
			expect(same(R.run(OpenCasesByPackageNoRevokerPathR, sources, ctx), withOpening)).toBe(true)
		}
		console.log(`QL02 groupBy: ${HISTORIES} histories, ${JSON.stringify(cov)}, ${keys} package groups, ${revoked} with a resolved case`)
		expect(keys).toBeGreaterThan(0)
		// The no-path variant is only a check if some group had a revoker to lose.
		expect(revoked).toBeGreaterThan(0)
	}, 300_000)
})

// ============================================================================
// The kit's own laws, on small values
// ============================================================================

describe("QL02: the reducer kit", () => {
	it("orders strings by code point, not by UTF-16 unit (§3.3)", () => {
		const [halfwidth, emoji] = ["｡", "\u{1F600}"]
		expect(halfwidth < emoji).toBe(false)
		expect(R.compareCodePoints(halfwidth, emoji)).toBe(-1)
		expect(R.compareCodePoints("ab", "a")).toBe(1)
		expect(R.compareCodePoints("a", "a")).toBe(0)
	})

	it("refuses a sum over a non-integer", () => {
		const kit = R.reducerKit<Ev<"ShiftStarted">>()
		const sum = R.triple(kit.sum("ShiftStarted", "payload.everySeconds"))
		const shift = (everySeconds: number) =>
			({
				tag: "ShiftStarted",
				id: `id-${everySeconds}`,
				occurredAt: DateTime.makeUnsafe(0),
				payload: { day: "d", everySeconds },
				parents: { courier: "c" },
			}) as unknown as Ev<"ShiftStarted">
		expect(R.run(sum, [shift(2), shift(3)])).toBe(5)
		expect(() => R.run(sum, [shift(1.5)])).toThrow(ReducerValueNotInteger)
	})
})
