/**
 * `Verify.model` on the library fixture (V08, first half): the report of
 * `docs/evaluation/2026-12-10-alchemy-domain-comparison.md` §3.5, and its
 * machine-readable summary, as snapshots (review round 1, C-19). Then what
 * fails the run: a broken rule, a declaration contradicted under merge, and a
 * search cut short at its budget unless `allow: { truncated: true }`.
 */
import { describe, expect, it } from "@effect/vitest"
import { Cause, Context, Effect, Exit, Layer, Result, Schema as S, Stream } from "effect"

import { EventStore, Model } from "causalog"
import { Memory } from "causalog/memory"
import * as Explore from "../laws/Explore.js"
import * as Report from "../laws/Report.js"
import * as Rules from "../laws/Rules.js"
import * as Story from "../Story.js"
import * as Verify from "../Verify.js"
import {
	ABookCanBeLoaned,
	AReturnedLoanStaysReturned,
	commands,
	library,
	Library,
	loanBook,
	LoanStatus,
	MemberCount,
	OneOpenLoanPerBook,
	OpenLoans,
	options,
	probeSetup,
	registerMember,
	registry,
	returnBook,
	setup,
} from "./libraryModel.js"

import type { Registry } from "causalog"

// ============================================================================
// Tests
// ============================================================================

describe("Verify.model", () => {
	it.effect("the library fixture passes, with the report of §3.5", () =>
		Effect.gen(function* () {
			const result = yield* Verify.model(Library, options)
			expect(result.report.passed).toBe(true)
			expect(result.text).toMatchSnapshot()
		})
	)

	it.effect("the machine-readable summary is a Schema value, round-tripped and snapshot-tested", () =>
		Effect.gen(function* () {
			const result = yield* Verify.model(Library, options)
			const encoded = Verify.encodeSummary(result.summary)
			const json = JSON.parse(JSON.stringify(encoded)) as unknown
			expect(S.decodeUnknownSync(Report.Summary)(json)).toEqual(result.summary)
			expect(result.summary).toMatchObject({ model: "Library", passed: true, failures: 0, notDone: 0 })
			expect(json).toMatchSnapshot()
		})
	)

	it.effect("a broken rule fails the run, with the counterexample in the report", () =>
		Effect.gen(function* () {
			const NoLoanEver = Rule.always("NoLoanEver", { over: OpenLoans, forEach: "BookAdded", holds: (open) => open === 0 })
			const error = yield* Effect.flip(Verify.model(library([NoLoanEver], [OpenLoans]), { ...options, replicas: { ...options.replicas, schedules: 0 } }))
			expect(error._tag).toBe("ModelUnverified")
			expect(error.report.summary.passed).toBe(false)
			const failing = error.report.summary.lines.filter((l) => l.fails)
			expect(failing.map((l) => [l.section, l.subject])).toContainEqual(["Checked", "NoLoanEver"])
			expect(error.message).toContain("✗ NoLoanEver")
			expect(error.message).toContain("always: broken by LoanBook {book: #0, member: #0}")
		})
	)

	it.effect("a rule declared underMerge: holds that breaks under merge fails the run; needsCoordination does not", () =>
		Effect.gen(function* () {
			const required = Rule.always("OneOpenLoanPerBook", {
				over: OpenLoans,
				forEach: "BookAdded",
				holds: (open) => open <= 1,
				underMerge: "holds",
			})
			const error = yield* Effect.flip(Verify.model(library([required], [OpenLoans]), options))
			const failing = error.report.summary.lines.filter((l) => l.fails)
			expect(failing.map((l) => [l.section, l.subject])).toEqual([["Under merge", "OneOpenLoanPerBook"]])
			expect(error.message).toContain('contradiction: declared underMerge: "holds", but broken under merge')

			const passed = yield* Verify.model(library([OneOpenLoanPerBook], [OpenLoans]), options)
			const line = passed.summary.lines.find((l) => l.section === "Under merge")
			expect(line).toMatchObject({ mark: "✗", detail: "always (underMerge: needsCoordination): needs coordination", fails: false })
		})
	)

	it.effect("a search cut short at its budget fails, unless allow: { truncated: true }", () =>
		Effect.gen(function* () {
			const tight = { ...options, search: { ...options.search, maxSequences: 5 } }
			const error = yield* Effect.flip(Verify.model(Library, tight))
			const notDone = error.report.summary.lines.filter((l) => l.section === "Not done")
			expect(notDone).toEqual([
				expect.objectContaining({ subject: "exhaustive search", mark: "✗", fails: true }),
			])
			expect(error.report.summary.coverage.truncated).toBe(true)

			const allowed = yield* Verify.model(Library, { ...tight, allow: { truncated: true } })
			expect(allowed.summary.passed).toBe(true)
			expect(allowed.summary.lines.filter((l) => l.section === "Not done")).toEqual([
				expect.objectContaining({ subject: "exhaustive search", mark: "⚠", fails: false }),
			])
		})
	)
})

// ============================================================================
// #372 (API G9a): each check on its own, named budgets, one seed, layerTest, the warnings first
// ============================================================================

/** Library fails without its setups (a loan needs a book and a member), so every #372 run passes them. */
const setups = { setup, probeSetup }

/** The report's eight sections: the header, the warnings and the verdict are not in them. */
const SECTION_NAMES: ReadonlyArray<string> = [
	"By construction",
	"Checked",
	"Under merge",
	"Reached",
	"Sampled",
	"Left out",
	"Assumed",
	"Not done",
]

/** A summary's section lines, each as one comparable string, sorted, duplicates kept. */
const allSectionLines = (summary: Report.Summary, sections: ReadonlyArray<string> = SECTION_NAMES): ReadonlyArray<string> =>
	summary.lines
		.filter((line) => sections.includes(line.section))
		.map((line) => JSON.stringify([line.section, line.mark, line.subject, line.detail, line.fails]))
		.sort()

/** A summary's section lines, without duplicates, sorted. */
const sectionLines = (summary: Report.Summary): ReadonlyArray<string> => [...new Set(allSectionLines(summary))].sort()

const sectionsOf = (summary: Report.Summary): ReadonlyArray<string> => [...new Set(summary.lines.map((line) => line.section))]

const subjectsIn = (summary: Report.Summary, section: string): ReadonlyArray<string> =>
	summary.lines.filter((line) => line.section === section).map((line) => line.subject)

const { Command, Filter, Id, Query, Rule } = Model.kit(registry)

/** LoanBook with its requirement removed: a second loan of a lent book is no longer refused. */
const weakLoanBook = Command.make("LoanBook", {
	description: "Loans a book to a member, whether or not it is on loan.",
	offline: false,
	input: { book: Id.existing("BookAdded"), member: Id.existing("MemberRegistered") },
	emits: ["BookLoaned"],
	handle: (input, chain) =>
		chain.add("loan", { tag: "BookLoaned", payload: {}, backlinks: { book: input.book, member: input.member } }),
})

/** Library with the weakened LoanBook: OneOpenLoanPerBook breaks. */
const weakened = Model.make("Library", {
	events: registry,
	commands: [weakLoanBook, returnBook, registerMember],
	queries: [OpenLoans, LoanStatus, MemberCount],
	rules: [OneOpenLoanPerBook, AReturnedLoanStaysReturned, ABookCanBeLoaned],
})

const lastLine = (text: string): string | undefined => text.trimEnd().split("\n").at(-1)

/** OneOpenLoanPerBook's counterexamples in a failed run: their sections, their commands and their stories. */
const brokenEvents = (failed: Verify.ModelUnverified) =>
	failed.report.counterexamples
		.filter((example) => example.rule === "OneOpenLoanPerBook")
		.map((example) => ({
			section: example.section,
			history: example.counterexample.history.map(Explore.formatStep),
			story: example.story,
		}))

/** Every numeric leaf of a budget, by its path. */
const numbersOf = (value: unknown, path = ""): ReadonlyArray<readonly [string, number]> =>
	typeof value === "number"
		? [[path, value]]
		: typeof value === "object" && value !== null
			? Object.entries(value)
					.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
					.flatMap(([key, inner]) => numbersOf(inner, path === "" ? key : `${path}.${key}`))
			: []

/** The law names a store-law violation carries (`StoreLaws.StoreLawViolated`). */
const STORE_LAW_VIOLATED =
	/store law (idempotence|order|missingParent|filterAlgebra|filterAgreement|conformance|convergence|positions) violated/

/** The tags of `Model.make`'s warnings (`Model.ModelWarning`). */
const WARNING_TAG = /QueryFoldUnanalysed|QueryUnbounded|QuerySourcesUnprobed|RuleSourcesUnprobed|BeyondHorizon/

/** A query Library does not have, with neither a bound nor a materialisation policy: `Model.make` warns QueryUnbounded. */
const unbounded = (name: string) =>
	Query.make(name, {
		description: "Every member, unbounded.",
		params: {},
		sources: () => Filter.tag("MemberRegistered"),
		fold: (f) => f.count(),
	})

const withQueries = (extra: ReadonlyArray<ReturnType<typeof unbounded>>) =>
	Model.make("Library", {
		events: registry,
		commands,
		queries: [OpenLoans, LoanStatus, MemberCount, ...extra],
		rules: [OneOpenLoanPerBook, AReturnedLoanStaysReturned, ABookCanBeLoaned],
	})

/** What a check's run is read for: its report, as text and as a summary. */
interface Ran {
	readonly text: string
	readonly summary: Report.Summary
}

/**
 * A check's run, typed. Until #372 builds the API, the call is `any`, and an `any` yielded in `Effect.gen` would type
 * the result and the test's requirements as `unknown`.
 */
const run = (effect: Effect.Effect<Ran, Verify.ModelUnverified>): Effect.Effect<Ran, Verify.ModelUnverified> => effect

/** A check's run that must fail: its ModelUnverified. */
const failed = (effect: Effect.Effect<unknown, Verify.ModelUnverified>): Effect.Effect<Verify.ModelUnverified, unknown> => Effect.flip(effect)

const warningsOf = (model: Model.Model) => model.warnings.map((warning) => [warning.query, warning._tag])

describe("Verify (#372)", () => {
	it.effect(
		"#372: each check runs on its own, and Verify.model is their sum",
		() =>
			Effect.gen(function* () {
				for (const seed of [1, 7]) {
					const same = { ...setups, budget: Verify.budget.small, seed, stores: [Memory.layerTest] }
					const rules = yield* run(Verify.rules(Library, same))
					const underMerge = yield* run(Verify.underMerge(Library, same))
					const orders = yield* run(Verify.orderIndependent(Library, same))
					const stores = yield* run(Verify.stores(Library, [Memory.layerTest], same))
					const sum = yield* Verify.model(Library, same)

					for (const part of [rules, underMerge, orders, stores]) expect(part.summary.passed).toBe(true)

					// Each check's own section.
					expect(subjectsIn(rules.summary, "Checked")).toEqual(
						expect.arrayContaining(["OneOpenLoanPerBook", "AReturnedLoanStaysReturned"])
					)
					expect(subjectsIn(rules.summary, "Reached")).toContain("ABookCanBeLoaned")
					expect(sectionsOf(rules.summary)).toContain("Sampled")
					expect(sectionsOf(rules.summary)).not.toContain("Under merge")
					expect(sectionsOf(rules.summary)).not.toContain("By construction")

					expect(subjectsIn(underMerge.summary, "Under merge")).toEqual(
						expect.arrayContaining(["OneOpenLoanPerBook", "AReturnedLoanStaysReturned"])
					)
					for (const other of ["Reached", "Sampled", "By construction"]) expect(sectionsOf(underMerge.summary)).not.toContain(other)

					expect(subjectsIn(orders.summary, "By construction")).toContain("MemberCount")
					expect(subjectsIn(orders.summary, "Checked")).toEqual(expect.arrayContaining(["OpenLoans", "LoanStatus"]))
					for (const other of ["Under merge", "Reached", "Sampled"]) expect(sectionsOf(orders.summary)).not.toContain(other)

					expect(
						stores.summary.lines.filter((line) => line.section === "Checked" && line.detail.includes("idempotence"))
					).toHaveLength(1)
					for (const other of ["Under merge", "Reached", "Sampled"]) expect(sectionsOf(stores.summary)).not.toContain(other)

					// Each check's Checked lines are its own: no check also runs another's checks.
					const parts = [rules, underMerge, orders, stores]
					for (const [i, part] of parts.entries())
						for (const other of parts.slice(i + 1)) {
							const theirs = new Set(allSectionLines(other.summary, ["Checked"]))
							expect(allSectionLines(part.summary, ["Checked"]).filter((line) => theirs.has(line))).toEqual([])
						}

					// Verify.model prints no line twice, and holds exactly those sections, with the same lines.
					expect(allSectionLines(sum.summary)).toEqual(sectionLines(sum.summary))
					expect(sectionLines(sum.summary)).toEqual(
						[...new Set([rules, underMerge, orders, stores].flatMap((part) => sectionLines(part.summary)))].sort()
					)
				}
			}),
		120_000
	)

	it.effect(
		"#372: a named budget sizes the search, and search replaces commands",
		() =>
			Effect.gen(function* () {
				const { small, default: standard, thorough } = Verify.budget
				const smallRun = yield* run(Verify.model(Library, { ...setups, budget: small, seed: 1 }))
				const defaultRun = yield* run(Verify.model(Library, { ...setups, budget: standard, seed: 1 }))
				expect(smallRun.summary.passed).toBe(true)
				expect(defaultRun.summary.passed).toBe(true)
				expect(smallRun.summary.coverage.sequences).toBeLessThan(defaultRun.summary.coverage.sequences)
				expect(smallRun.summary.coverage.schedules).toBeLessThan(defaultRun.summary.coverage.schedules)

				// thorough, read and not run: each of its numbers at least default's.
				const defaults = numbersOf(standard)
				const thorougher = numbersOf(thorough)
				expect(defaults.length).toBeGreaterThan(0)
				expect(thorougher.map(([path]) => path)).toEqual(defaults.map(([path]) => path))
				for (const [i, [path, value]] of thorougher.entries())
					expect({ path, value: value >= defaults[i]![1] }).toEqual({ path, value: true })

				// An override on top of a budget.
				const shallow = yield* run(Verify.model(Library, { ...setups, budget: small, search: { depth: 1 }, seed: 1 }))
				expect(shallow.summary.coverage.sequences).toBeLessThan(smallRun.summary.coverage.sequences)
			}),
		120_000
	)

	it.effect(
		"#372: one seed, and a failing report ends with the line that replays it",
		() =>
			Effect.gen(function* () {
				const small = Verify.budget.small
				const first = yield* failed(Verify.model(weakened, { ...setups, budget: small, seed: 3 }))
				expect(first._tag).toBe("ModelUnverified")
				expect(first.report.counterexamples.map((example) => example.rule)).toContain("OneOpenLoanPerBook")
				expect(lastLine(first.report.text)).toBe("replay: seed 3, budget small")

				const again = yield* failed(Verify.model(weakened, { ...setups, budget: small, seed: 3 }))
				expect(brokenEvents(again).length).toBeGreaterThan(0)
				expect(brokenEvents(again)).toEqual(brokenEvents(first))

				const eleven = yield* failed(Verify.model(weakened, { ...setups, budget: Verify.budget.default, seed: 11 }))
				expect(eleven._tag).toBe("ModelUnverified")
				expect(lastLine(eleven.report.text)).toBe("replay: seed 11, budget default")

				// No other option accepts a seed: one planted in each group is refused, or changes nothing.
				const planted = {
					...setups,
					budget: small,
					seed: 3,
					search: { seed: 99 },
					commands: { seed: 99 },
					replicas: { seed: 99 },
					walks: { seed: 99 },
					orders: { seed: 99 },
					storeLaws: { seed: 99 },
				} as unknown as Verify.ModelOptions
				const seeded = yield* Effect.exit(Verify.model(weakened, planted))
				expect(Exit.isFailure(seeded)).toBe(true)
				const refusal = Exit.isFailure(seeded) ? Cause.squash(seeded.cause) : undefined
				if (refusal instanceof Verify.ModelUnverified) expect(refusal.report.text).toBe(first.report.text)
			}),
		120_000
	)

	it.effect(
		"#372: memory: Verify.stores runs the store laws on Memory.layerTest, and fails a broken store",
		() =>
			Effect.gen(function* () {
				const passed = yield* run(Verify.stores(Library, [Memory.layerTest], { histories: 4, maxEvents: 6 }))
				expect(passed.summary.passed).toBe(true)

				const memoryTest = Memory.layerTest
				/** Memory.layerTest, but each query's result loses its last event. */
				const dropsLast = (events: Registry.Any) =>
					Layer.effectContext(
						Effect.gen(function* () {
							const context = yield* Layer.build(memoryTest(events))
							const store = Context.get(context, EventStore)
							const query = ((filter: never, queryOptions: never) =>
								Effect.map(store.query(filter, queryOptions), (stream) =>
									Stream.unwrap(Effect.map(Stream.runCollect(stream), (all) => Stream.fromIterable(all.slice(0, -1))))
								)) as unknown as typeof store.query
							return Context.add(context, EventStore, { ...store, query })
						})
					)
				const broken = yield* failed(Verify.stores(Library, [dropsLast], { histories: 4, maxEvents: 6 }))
				expect(broken.message).toMatch(STORE_LAW_VIOLATED)
			}),
		60_000
	)

	it.effect(
		"#372: the report starts with the model's warnings",
		() =>
			Effect.gen(function* () {
				const reportOf = (model: Model.Model) => Effect.map(Verify.model(model, { ...setups, budget: Verify.budget.small, seed: 1 }), (result) => result.text.split("\n"))
				const expectWarning = (line: string | undefined, query: string, tag: string) => {
					expect(line).toContain(query)
					expect(line).toContain(tag)
				}

				// Library as it is: two warnings, by query name.
				expect(warningsOf(Library)).toEqual([
					["LoanStatus", "QueryFoldUnanalysed"],
					["OpenLoans", "QueryFoldUnanalysed"],
				])
				const asIs = yield* reportOf(Library)
				expectWarning(asIs[0], "LoanStatus", "QueryFoldUnanalysed")
				expectWarning(asIs[1], "OpenLoans", "QueryFoldUnanalysed")
				expect(asIs[2]).not.toMatch(WARNING_TAG)

				// One more exposed query, unbounded: its line sits where its name sorts.
				const withOne = withQueries([unbounded("MemberList")])
				expect(warningsOf(withOne)).toEqual([
					["LoanStatus", "QueryFoldUnanalysed"],
					["MemberList", "QueryUnbounded"],
					["OpenLoans", "QueryFoldUnanalysed"],
				])
				const one = yield* reportOf(withOne)
				expectWarning(one[0], "LoanStatus", "QueryFoldUnanalysed")
				expectWarning(one[1], "MemberList", "QueryUnbounded")
				expectWarning(one[2], "OpenLoans", "QueryFoldUnanalysed")
				expect(one[3]).not.toMatch(WARNING_TAG)

				// Two: both lines, in name order.
				const withTwo = withQueries([unbounded("MemberList"), unbounded("AllMembers")])
				const two = yield* reportOf(withTwo)
				expectWarning(two[0], "AllMembers", "QueryUnbounded")
				expectWarning(two[1], "LoanStatus", "QueryFoldUnanalysed")
				expectWarning(two[2], "MemberList", "QueryUnbounded")
				expectWarning(two[3], "OpenLoans", "QueryFoldUnanalysed")
				expect(two[4]).not.toMatch(WARNING_TAG)
			}),
		120_000
	)
})

// ============================================================================
// The one seed reaches every sampled part, and the replay line names what it needs
// ============================================================================

/** LoanBook unchecked, so loans pile up; AtMostTwoOpenLoans then breaks only in a schedule longer than two branches of one command. */
const loanAny = Command.make("LoanBook", {
	description: "Loans a book to a member, unchecked.",
	offline: false,
	input: { book: Id.existing("BookAdded"), member: Id.existing("MemberRegistered") },
	emits: ["BookLoaned"],
	handle: (input, chain) =>
		chain.add("loan", { tag: "BookLoaned", payload: {}, backlinks: { book: input.book, member: input.member } }),
})

const AtMostTwoOpenLoans = Rule.always("AtMostTwoOpenLoans", {
	over: OpenLoans,
	forEach: "BookAdded",
	holds: (open) => open <= 2,
	underMerge: "needsCoordination",
})

/** A model the two-branch search cannot break, so only the sampled schedules, drawn from the seed, can. */
const piling = Model.make("Library", {
	events: registry,
	commands: [loanAny, returnBook, registerMember],
	queries: [OpenLoans, LoanStatus, MemberCount],
	rules: [AtMostTwoOpenLoans],
})

/** A check's report, whether it passed or failed. */
const reportOf = <A extends Verify.CheckReport>(effect: Effect.Effect<A, Verify.ModelUnverified<A>>) =>
	Effect.map(Effect.result(effect), (result) => (Result.isSuccess(result) ? result.success : result.failure.report))

const small = (seed: number) => ({ ...setups, budget: Verify.budget.small, seed })

describe("Verify's one seed", () => {
	it.effect("drives the walks: two seeds walk differently, and Sampled prints the seed walked with", () =>
		Effect.gen(function* () {
			const walked = (report: Verify.RulesReport) => report.walks.exploration.sequences.map((steps) => steps.map(Explore.formatStep).join(" → "))
			const one = yield* Verify.rules(Library, small(1))
			const two = yield* Verify.rules(Library, small(2))
			expect(walked(two)).not.toEqual(walked(one))
			for (const [seed, report] of [[1, one], [2, two]] as const) {
				expect(report.walks.exploration.seed).toBe(seed)
				expect(report.text).toContain(`stale (seed ${seed}; `)
			}
		})
	)

	it.effect("drives the replica schedules: a rule only a sampled schedule breaks is found under one seed and not another", () =>
		Effect.gen(function* () {
			const counterexample = (seed: number) =>
				Effect.map(reportOf(Verify.underMerge(piling, { ...small(seed), search: { depth: 1 } })), (report) => report.merge?.results[0]?.counterexample)
			expect(yield* counterexample(1)).toBeUndefined()
			const found = yield* counterexample(4)
			expect(found?._tag).toBe("Schedule")
			// The schedule's own seed is drawn from the one seed: one per schedule, from it on.
			const seed = found?._tag === "Schedule" ? found.seed : -1
			expect(seed).toBeGreaterThanOrEqual(4)
			expect(seed).toBeLessThan(4 + Verify.budget.small.replicas.schedules)
		})
	)

	it.effect("drives the orders: two seeds generate different histories to check the queries over", () =>
		Effect.gen(function* () {
			const checked = (report: Verify.CheckReport) => subjectsIn(report.summary, "Checked").map((subject, i) => [subject, report.summary.lines.filter((line) => line.section === "Checked")[i]!.detail])
			const one = yield* Verify.orderIndependent(Library, small(1))
			const three = yield* Verify.orderIndependent(Library, small(3))
			expect(checked(three)).not.toEqual(checked(one))
		})
	)

	it.effect("drives the store laws: two seeds generate different histories, and the report prints the seed used", () =>
		Effect.gen(function* () {
			const one = yield* Verify.stores(Library, [Memory.layerTest], { budget: Verify.budget.small, seed: 1 })
			const two = yield* Verify.stores(Library, [Memory.layerTest], { budget: Verify.budget.small, seed: 2 })
			expect(two.text).not.toEqual(one.text.replace("seed 1)", "seed 2)"))
			expect(one.text).toContain("adversarial, seed 1)")
			expect(two.text).toContain("adversarial, seed 2)")
		})
	)
})

describe("Verify's replay line", () => {
	it.effect("names the budget groups an option overrode, since the seed and the budget alone do not replay the run", () =>
		Effect.gen(function* () {
			const overridden = yield* failed(Verify.model(weakened, { ...small(3), search: { depth: 2 }, walks: { count: 4 } }))
			expect(lastLine(overridden.report.text)).toBe("replay: seed 3, budget small, with search, walks overridden")
			// A key no group has (an old seed) overrides nothing, and is not named.
			const seeded = yield* failed(Verify.model(weakened, { ...small(3), walks: { seed: 9 } } as unknown as Verify.ModelOptions))
			expect(lastLine(seeded.report.text)).toBe("replay: seed 3, budget small")
		})
	)
})

/** The names an entry exports: its own keys, and the keys of each namespace it exports. */
const namesOf = (entry: Readonly<Record<string, unknown>>): ReadonlyArray<string> =>
	Object.entries(entry).flatMap(([key, value]) =>
		Object.prototype.toString.call(value) === "[object Module]" ? [key, ...Object.keys(value as object)] : [key]
	)

describe("the verdicts, named by the rule (#523)", () => {
	it.effect("#523: a model that fails verification is ModelUnverified, and a story that deviates StoryDeviated", () =>
		Effect.gen(function* () {
			// The file's failing model: a rule every loan breaks.
			const NoLoanEver = Rule.always("NoLoanEver", { over: OpenLoans, forEach: "BookAdded", holds: (open) => open === 0 })
			const Broken = library([NoLoanEver], [OpenLoans])
			const unverified = yield* Effect.flip(Verify.model(Broken, { ...options, replicas: { ...options.replicas, schedules: 0 } }))
			expect(unverified._tag).toBe("ModelUnverified")
			expect(unverified).toBeInstanceOf(Verify.ModelUnverified)
			expect(unverified.report.summary.lines.filter((l) => l.fails).map((l) => [l.section, l.subject])).toContainEqual(["Checked", "NoLoanEver"])

			// Story.test.ts's story whose second step is refused against its script: refused with no name, where it
			// refused BookAlreadyLoaned.
			const book = { title: "Seeing Like a State", isbn: "978-0300078152" }
			const input = { book: Story.ref("book"), member: Story.ref("mary") }
			const deviated = yield* Effect.flip(
				Story.make(Library)
					.given((chain) =>
						chain
							.add("book", { tag: "BookAdded", payload: book, backlinks: {} })
							.add("mary", { tag: "MemberRegistered", payload: { name: "Mary" }, backlinks: {} })
					)
					.when(loanBook, input).then({ loan: "BookLoaned" }).when(loanBook, input).refused().run()
			)
			expect(deviated._tag).toBe("StoryDeviated")
			expect(deviated).toBeInstanceOf(Story.StoryDeviated)
			expect(deviated.step).toBe(1)
			expect(deviated.message).toContain("step 2: ")

			// A story whose rule breaks at the end: no step.
			const brokenAtEnd = yield* Effect.flip(
				Story.make(Broken)
					.given((chain) =>
						chain
							.add("book", { tag: "BookAdded", payload: book, backlinks: {} })
							.add("mary", { tag: "MemberRegistered", payload: { name: "Mary" }, backlinks: {} })
					)
					.when(loanBook, input).then({ loan: "BookLoaned" }).run()
			)
			expect(brokenAtEnd._tag).toBe("StoryDeviated")
			expect(brokenAtEnd.step).toBeUndefined()
			expect(brokenAtEnd.broken.map((b) => b.rule)).toEqual(["NoLoanEver"])

			const names = namesOf(yield* Effect.promise(() => import("../index.js")))
			expect(names).not.toContain("VerifyFailed")
			expect(names).not.toContain("StoryFailed")
		})
	)
})

// ============================================================================
// #505 (TE-4, V-1): the store footprints are probed over is named for what it is
// ============================================================================

/** The fixture's Library, which the #505 variant below shadows. */
const LibraryFixture = Library

describe("#505: footprintSetup", () => {
	/**
	 * Library with ReturnBook reading its loan's returns itself, in place of the LoanIsOpen requirement (owner
	 * amendment (1) of #505): its reads are not a query template, so its footprint is probed, and the setup holds no
	 * loan to probe it over.
	 */
	const kit = Model.kit(registry)
	const probedReturnBook = kit.Command.make("ReturnBook", {
		description: "Returns a loan, reading the loan's returns itself.",
		offline: true,
		input: { loan: kit.Id.existing("BookLoaned") },
		reads: (input) => ({ returns: kit.Filter.tag("BookReturned").tracesTo(input.loan, { via: "loan" }) }),
		emits: ["BookReturned"],
		handle: (input, chain) => chain.add("return", { tag: "BookReturned", payload: {}, backlinks: { loan: input.loan } }),
	})
	const Library = Model.make("Library", {
		events: registry,
		commands: [loanBook, probedReturnBook, registerMember],
		queries: LibraryFixture.queries,
		rules: LibraryFixture.rules,
	})

	it.effect.fails("#505: the store footprints are probed over is footprintSetup", () =>
		Effect.gen(function* () {
			// @ts-expect-error #505: not built yet
			const probed = yield* Verify.model(Library, { setup, footprintSetup: probeSetup, budget: Verify.budget.small, seed: 1 })
			expect(probed.summary.passed).toBe(true)
			expect(probed.text).not.toContain("no probe reached")
			expect(probed.summary.lines.filter((line) => line.detail.includes("no probe reached"))).toEqual([])

			// Without it, ReturnBook cannot be probed over the setup (it takes a loan the setup does not hold).
			const unprobed = yield* Effect.flip(Verify.model(Library, { setup, budget: Verify.budget.small, seed: 1 }))
			expect(unprobed).toBeInstanceOf(Verify.ModelUnverified)
			const lint = unprobed.report.summary.lines.filter((line) => line.section === "Not done" && line.subject === "lint of ReturnBook")
			expect(lint.length).toBeGreaterThan(0)
			for (const line of lint) {
				expect(line.detail).toContain("footprintSetup")
				expect(line.detail).not.toContain("probeSetup")
			}

			// The rules lint.
			// @ts-expect-error #505: not built yet
			expect(yield* Rules.lint(Library, { setup, footprintSetup: probeSetup })).toEqual([])
			const findings = yield* Rules.lint(Library, { setup })
			expect(findings.map((finding) => [finding.command, finding.probed])).toEqual([
				["ReturnBook", false],
				["ReturnBook", false],
			])
			for (const finding of findings) {
				expect(Rules.describeUnpinned(finding)).toContain("footprintSetup")
				expect(Rules.describeUnpinned(finding)).not.toContain("probeSetup")
			}
		})
	)
})
