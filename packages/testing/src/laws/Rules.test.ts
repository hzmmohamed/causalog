/**
 * Rules over the command explorer's histories on the library fixture:
 * the fixture's three rules are checked (always, stable, sometimes); a rule
 * broken by a weakened command (the requirement's pin made advisory) or by a
 * wrong statement fails with a shortest history; a sometimes rule nothing
 * reaches is unreachable; and a counterexample names its down-sets. Before
 * any history: the unpinned-filter lint fires on LoanBook with its pin
 * removed, and ReviewBook, whose reviews no rule reads, is not explored.
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit } from "effect"

import { EventStore, Model, Registry } from "causalog"
import type { Rule as RuleTypes } from "causalog"
import { DraftEventChain } from "causalog/store"
import { Footprint } from "../internal/coreSource.js"
import { libraryDomains } from "../libraryRegistry.js"
import * as Explore from "./Explore.js"
import * as Rules from "./Rules.js"

/** The library, and reviews of a book: a tag no rule reads. */
const registry = Registry.define({
	...libraryDomains,
	Catalog: {
		...libraryDomains.Catalog,
		BookReviewed: { payload: {}, backlinks: { book: "BookAdded" }, oneFactPer: "occurrence" },
	},
})
const { Command, Requirement, Query, Filter, Id, refuse, Rule } = Model.kit(registry)

// ============================================================================
// The fixture: one book, two members; loans, returns and reviews
// ============================================================================

/** How many times a LoanBook handler ran: only exploring runs one (a probe stops at the capture). */
let loanHandlerRuns = 0

/** A book's loans, counted. */
const bookLoans = Query.make("BookLoans", {
	description: "How many times a book was loaned.",
	params: { book: Id("BookAdded") },
	sources: ({ book }) => Filter.tag("BookLoaned").tracesTo(book, { via: "book" }),
	fold: (f) => f.reduce(0, (count) => count + 1),
})

/** A loan's returns, counted. */
const loanReturns = Query.make("LoanReturns", {
	description: "How many times a loan was returned.",
	params: { loan: Id("BookLoaned") },
	sources: ({ loan }) => Filter.tag("BookReturned").tracesTo(loan, { via: "loan" }),
	fold: (f) => f.reduce(0, (count) => count + 1),
})

/** "The book has no open loan". */
const bookIsAvailable = Requirement.make("Book is available", {
	over: bookLoans,
	holds: (loans) => loans === 0,
	otherwise: refuse("BookAlreadyLoaned", "This book is already on loan."),
	description: "The book has no loan.",
})

const loanIsOpen = Requirement.make("Loan is open", {
	over: loanReturns,
	holds: (returns) => returns === 0,
	otherwise: refuse("LoanAlreadyReturned", "This loan was already returned."),
	description: "The loan has not been returned.",
})

const loanBook = (advisory: boolean) =>
	Command.make("LoanBook", {
		description: "Loans a book to a member.",
		offline: false,
		input: { book: Id.existing("BookAdded"), member: Id.existing("MemberRegistered") },
		requires: (input) => [bookIsAvailable.for({ book: input.book })],
		// Pinned unless `advisory`: the read declared unpinned removes the pin.
		...(advisory ? { unpinned: { "Book is available": { reason: "the pin removed, for the test" } } } : {}),
		emits: ["BookLoaned"],
		handle: (input, chain) => {
			loanHandlerRuns++
			return chain.add("loan", { tag: "BookLoaned", payload: {}, backlinks: { book: input.book, member: input.member } })
		},
	})

const returnBook = Command.make("ReturnBook", {
	description: "Returns a loan.",
	offline: true,
	input: { loan: Id.existing("BookLoaned") },
	requires: (input) => [loanIsOpen.for({ loan: input.loan })],
	emits: ["BookReturned"],
	handle: (input, chain) => chain.add("return", { tag: "BookReturned", payload: {}, backlinks: { loan: input.loan } }),
})

/** A review of a book: no rule reads reviews, and no requirement guards one. */
const reviewBook = Command.make("ReviewBook", {
	description: "Reviews a book.",
	offline: true,
	input: { book: Id.existing("BookAdded") },
	emits: ["BookReviewed"],
	handle: (input, chain) => chain.add("review", { tag: "BookReviewed", payload: {}, backlinks: { book: input.book } }),
})

/** One book and two members, Mary and Bob. */
const setup = Effect.gen(function* () {
	const store = yield* EventStore
	yield* store.append(
		DraftEventChain.make(registry)
			.add("book", { tag: "BookAdded", payload: { title: "Seeing Like a State", isbn: "978-0300078152" }, backlinks: {} })
			.add("mary", { tag: "MemberRegistered", payload: { name: "Mary" }, backlinks: {} })
			.add("bob", { tag: "MemberRegistered", payload: { name: "Bob" }, backlinks: {} })
	)
})

/**
 * The setup and a loan: the store footprints are probed over, so ReturnBook,
 * whose input names a loan, is probed too. Exploring still starts from `setup`.
 */
const probeSetup = Effect.gen(function* () {
	const store = yield* EventStore
	yield* store.append(
		DraftEventChain.make(registry)
			.add("book", { tag: "BookAdded", payload: { title: "Seeing Like a State", isbn: "978-0300078152" }, backlinks: {} })
			.add("mary", { tag: "MemberRegistered", payload: { name: "Mary" }, backlinks: {} })
			.add("loan", (ctx) => ({ tag: "BookLoaned", payload: {}, backlinks: { book: ctx.refs.book, member: ctx.refs.mary } }))
	)
})

/** The open loans of a book: its loans less those returned. */
const OpenLoans = Query.make("OpenLoans", {
	description: "The open loans of a book: its loans less those returned.",
	params: { book: Id("BookAdded") },
	sources: ({ book }) =>
		Filter.or(
			Filter.tag("BookLoaned").tracesTo(book, { via: "book" }),
			Filter.tag("BookReturned").tracesTo(book, { via: "loan.book" })
		),
	fold: (f) =>
		f.reduce(0, (open, event) => (event.tag === "BookLoaned" ? open + 1 : open - 1)),
	bound: { events: 1_000 },
})

/** A loan's status. */
const LoanStatus = Query.make("LoanStatus", {
	description: "A loan's status.",
	params: { loan: Id("BookLoaned") },
	sources: ({ loan }) => Filter.tag("BookReturned").tracesTo(loan, { via: "loan" }),
	fold: (f) => f.reduce<"Open" | "Returned">("Open", () => "Returned"),
	bound: { events: 10 },
})

const OneOpenLoanPerBook = Rule.always("OneOpenLoanPerBook", {
	over: OpenLoans,
	forEach: "BookAdded",
	holds: (open) => open <= 1,
	underMerge: "needsCoordination",
})

const AReturnedLoanStaysReturned = Rule.stable("AReturnedLoanStaysReturned", {
	over: LoanStatus,
	forEach: "BookLoaned",
	holds: ({ before, after }) => before !== "Returned" || after === "Returned",
	underMerge: "holds",
})

const ABookCanBeLoaned = Rule.sometimes("ABookCanBeLoaned", {
	over: OpenLoans,
	forEach: "BookAdded",
	holds: (open) => open === 1,
})

/** The library, with LoanBook's pin advisory when `advisory`, and `rules`. */
const library = (advisory: boolean, rules: ReadonlyArray<RuleTypes.AnyRule>) =>
	Model.make("Library", {
		events: registry,
		commands: [loanBook(advisory), returnBook, reviewBook],
		queries: [OpenLoans, LoanStatus],
		rules,
	})

const options = { depth: 3, staleness: 1, setup, probeSetup } satisfies Rules.CheckOptions

describe("Rules (V06)", () => {
	it.effect("the fixture's three rules are checked over the explored histories", () =>
		Effect.gen(function* () {
			const model = library(false, [OneOpenLoanPerBook, AReturnedLoanStaysReturned, ABookCanBeLoaned])
			const report = yield* Rules.check(model, options)
			expect(report.exploration.truncated).toBe(false)
			expect(report.histories).toBe(report.exploration.sequences.length + 1)
			expect(report.results.map((r) => [r.rule, r.verdict._tag])).toEqual([
				["OneOpenLoanPerBook", "Holds"],
				["AReturnedLoanStaysReturned", "Holds"],
				["ABookCanBeLoaned", "Reached"],
			])
			// Checked, not vacuous: the stable rule saw pairs with a return in them.
			expect(report.results[1]!.distinct).toBeGreaterThan(1)
			expect(report.results[0]!.checks).toBe(report.histories)
			const reached = report.results[2]!.verdict
			if (reached._tag !== "Reached") throw new Error("unreachable")
			expect(reached.history.map((step) => step.plan.command)).toEqual(["LoanBook"])
			expect(reached.answer).toBe(1)
			expect(report.text).toContain("✓ OneOpenLoanPerBook")
			expect(report.text).toContain("sometimes: reached by LoanBook {book: #0, member: #0}")
			expect(report.lint).toEqual([])
			expect(report.skipped).toEqual(["ReviewBook"])
			expect(report.text).toContain("skipped (cannot affect a rule): ReviewBook")
		})
	)

	it.effect("a rule's footprint: its query's source tags and its forEach tag", () =>
		Effect.gen(function* () {
			expect(yield* Footprint.of(OneOpenLoanPerBook)).toEqual({
				rule: "OneOpenLoanPerBook",
				sources: ["BookLoaned", "BookReturned"],
				forEach: "BookAdded",
				reads: ["BookAdded", "BookLoaned", "BookReturned"],
			})
			expect(yield* Footprint.of(AReturnedLoanStaysReturned)).toEqual({
				rule: "AReturnedLoanStaysReturned",
				sources: ["BookReturned"],
				forEach: "BookLoaned",
				reads: ["BookLoaned", "BookReturned"],
			})
		})
	)

	it.effect("with LoanBook's pin removed, the lint fires before any history is generated", () =>
		Effect.gen(function* () {
			const rules = [OneOpenLoanPerBook, AReturnedLoanStaysReturned, ABookCanBeLoaned]
			// Kept: every command that can break a rule pins a filter over its sources.
			expect(yield* Rules.lint(library(false, rules), options)).toEqual([])

			const findings = yield* Rules.lint(library(true, rules), options)
			expect(findings).toEqual([
				{
					command: "LoanBook",
					rule: "OneOpenLoanPerBook",
					emits: ["BookLoaned"],
					sources: ["BookLoaned", "BookReturned"],
					probed: true,
				},
			])

			loanHandlerRuns = 0
			const exit = yield* Effect.exit(Rules.check(library(true, rules), options))
			expect(Exit.isFailure(exit)).toBe(true)
			const error = Exit.isFailure(exit) ? (exit.cause.reasons[0] as { error?: Rules.FilterUnpinned }).error : undefined
			expect(error?._tag).toBe("FilterUnpinned")
			expect(error?.findings).toEqual(findings)
			expect(error?.message).toBe(
				"LoanBook can break OneOpenLoanPerBook: it emits BookLoaned, which the rule reads, and pins no filter over the rule's sources (BookLoaned, BookReturned)"
			)
			// No LoanBook ran: no history was generated.
			expect(loanHandlerRuns).toBe(0)
		})
	)

	it.effect("without a store to probe over, a command naming stored events is not probed: the lint says so", () =>
		Effect.gen(function* () {
			const findings = yield* Rules.lint(library(true, [OneOpenLoanPerBook]), { depth: 3 })
			expect(findings.map((f) => [f.command, f.probed])).toEqual([
				["LoanBook", false],
				["ReturnBook", false],
			])
			expect(Rules.describeUnpinned(findings[0]!)).toContain("its pins are unknown")
			// Over the setup alone ReturnBook (its input names a loan) is unprobed:
			// check reports it without failing, and skips nothing.
			const report = yield* Rules.check(library(false, [OneOpenLoanPerBook]), { depth: 3, staleness: 1, setup })
			expect(report.lint.map((f) => [f.command, f.probed])).toEqual([["ReturnBook", false]])
			expect(report.skipped).toEqual([])
			expect(report.results[0]!.verdict._tag).toBe("Holds")
		})
	)

	it.effect.fails("#503: without a store to probe over, a command over function-form queries is linted from their templates", () =>
		Effect.gen(function* () {
			// The fixture's queries are all functions; their templates are detected, so no store is needed.
			const advisory = yield* Rules.lint(library(true, [OneOpenLoanPerBook]), { depth: 3 })
			expect(advisory.map((f) => [f.command, f.probed])).toEqual([["LoanBook", true]])
			expect(Rules.describeUnpinned(advisory[0]!)).not.toContain("its pins are unknown")
			// Second set: with the pin kept, LoanBook and ReturnBook pin the rule's sources.
			expect(yield* Rules.lint(library(false, [OneOpenLoanPerBook]), { depth: 3 })).toEqual([])
		})
	)

	it.effect("skipping the commands that cannot affect a rule reduces the explored sequences", () =>
		Effect.gen(function* () {
			const model = library(false, [OneOpenLoanPerBook, AReturnedLoanStaysReturned, ABookCanBeLoaned])
			const all = yield* Rules.check(model, { ...options, skip: false })
			const skipped = yield* Rules.check(model, options)
			const before = all.exploration.sequences.length
			const after = skipped.exploration.sequences.length
			console.log(`Rules (V06) skipping on the fixture: ${before} explored sequences before, ${after} after`)
			expect(all.skipped).toEqual([])
			expect(skipped.skipped).toEqual(["ReviewBook"])
			expect(after).toBeLessThan(before)
			// The same verdicts either way.
			expect(skipped.results.map((r) => r.verdict._tag)).toEqual(all.results.map((r) => r.verdict._tag))
		})
	)

	it.effect("with LoanBook's pin made advisory, OneOpenLoanPerBook fails with the shortest history", () =>
		Effect.gen(function* () {
			const model = library(true, [OneOpenLoanPerBook])
			const exit = yield* Effect.exit(Rules.check(model, { ...options, lint: "warn" }))
			expect(Exit.isFailure(exit)).toBe(true)
			const error = Exit.isFailure(exit) ? (exit.cause.reasons[0] as { error?: Rules.RuleBroken }).error : undefined
			expect(error?._tag).toBe("RuleBroken")
			expect(error?.rule).toBe("OneOpenLoanPerBook")
			const verdict = error!.report.results[0]!.verdict
			if (verdict._tag !== "Broken" || verdict.counterexample._tag !== "Always") throw new Error("expected Broken")
			// Two loans of the one book, the second against the snapshot before the first.
			const { history, answer } = verdict.counterexample
			expect(history.map((step) => [step.plan.command, step.plan.lag, step.outcome._tag])).toEqual([
				["LoanBook", 0, "Accepted"],
				["LoanBook", 1, "Accepted"],
			])
			expect(answer).toBe(2)
			expect(error!.message).toContain("✗ OneOpenLoanPerBook  always: broken by LoanBook")
			expect(error!.message).toContain("(stale 1)")
			// The lint's finding is reported with the counterexample.
			expect(error!.report.lint.map((f) => [f.command, f.rule])).toEqual([["LoanBook", "OneOpenLoanPerBook"]])
			expect(error!.message).toContain("⚠ LoanBook can break OneOpenLoanPerBook")
		})
	)

	it.effect("the same rule holds when the pin is kept: the stale LoanBook conflicts", () =>
		Effect.gen(function* () {
			const report = yield* Rules.check(library(false, [OneOpenLoanPerBook]), options)
			const conflicted = report.exploration.sequences.some((sequence) =>
				sequence.some((step) => step.outcome._tag === "Conflict")
			)
			expect(conflicted).toBe(true)
			expect(report.results[0]!.verdict._tag).toBe("Holds")
		})
	)

	it.effect("a stable rule that is wrong fails with the shortest history and the down-sets either side", () =>
		Effect.gen(function* () {
			const ALoanStaysOpen = Rule.stable("ALoanStaysOpen", {
				over: LoanStatus,
				forEach: "BookLoaned",
				holds: ({ before, after }) => before === after,
			})
			const report = yield* Rules.evaluate(library(false, [ALoanStaysOpen]), options)
			const verdict = report.results[0]!.verdict
			if (verdict._tag !== "Broken" || verdict.counterexample._tag !== "Stable") throw new Error("expected Broken")
			const example = verdict.counterexample
			expect(example.history.map((step) => step.plan.command)).toEqual(["LoanBook", "ReturnBook"])
			expect(example.before).toEqual({ sources: [], answer: "Open" })
			expect(example.after.answer).toBe("Returned")
			expect(example.after.sources).toHaveLength(1)
			expect(report.text).toContain("before  sources []")
		})
	)

	it.effect("a sometimes rule nothing reaches is unreachable after an exhaustive exploration", () =>
		Effect.gen(function* () {
			const TwoOpenLoans = Rule.sometimes("TwoOpenLoans", {
				over: OpenLoans,
				forEach: "BookAdded",
				holds: (open) => open === 2,
			})
			const report = yield* Rules.evaluate(library(false, [TwoOpenLoans]), options)
			expect(report.results[0]!.verdict._tag).toBe("Unreachable")
			expect(report.text).toContain("✗ TwoOpenLoans")
		})
	)

	it.effect("over a walk, an unreached sometimes rule is NotReached", () =>
		Effect.gen(function* () {
			const TwoOpenLoans = Rule.sometimes("TwoOpenLoans", {
				over: OpenLoans,
				forEach: "BookAdded",
				holds: (open) => open === 2,
			})
			const model = library(false, [TwoOpenLoans])
			const exploration = yield* Explore.walk(model, { seed: 1, walks: 5, depth: 3, staleness: 1, setup })
			const report = yield* Rules.evaluate(model, { exploration, setup })
			expect(report.results[0]!.verdict._tag).toBe("NotReached")
		})
	)
})
