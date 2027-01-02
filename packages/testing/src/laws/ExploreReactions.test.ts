/**
 * #232 (RX03): reactions in the command explorer (`docs/architecture/queries.md` §8, DR-33). A reaction runs
 * later than its event, as a step of its own: `Explore.run` tries it right after the event and after other
 * commands, `Rules.check` keeps a command that matters only through a reaction, `Verify.model` finds a rule a
 * reaction breaks and names the reaction in the counterexample, and every search stays reproducible.
 *
 * The fixture is the library: one book, three members (Mary, Bob, Ann) and Mary's open loan. A loan is one fact
 * per book and member, so lending the book to one member twice records one loan. `LoanBook` lends a book with no
 * open loan. The reaction `LendOnReturn` lends a returned book to the first other member, through `LendBook`, a
 * command with no requirement that no sequence runs but the reaction.
 *
 * How a test reads a reaction's step: `step.plan.reaction` is `{ name, event: { id, tag } }`, the reaction and the
 * event that set it off (the shape of `Reaction.Status`'s event); a command's step has none.
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect, Schema as S, Stream } from "effect"

import { Commands, EventStore, Model, Reaction, Registry } from "causalog"
import { DraftEventChain } from "causalog/store"
import { libraryDomains } from "../libraryRegistry.js"
import * as Verify from "../Verify.js"
import * as Explore from "./Explore.js"
import * as Rules from "./Rules.js"
import * as Shrink from "./Shrink.js"
import * as Story from "../Story.js"

const registry = Registry.define({
	...libraryDomains,
	Desk: {
		/** A member recommends a book: no rule reads it. */
		BookRecommended: {
			payload: {},
			backlinks: { book: "BookAdded", member: "MemberRegistered" },
			oneFactPer: ["book", "member"],
		},
		/** A return found wrong, which opens its loan again. */
		ReturnReopened: { payload: {}, backlinks: { loan: "BookLoaned" }, oneFactPer: ["loan"] },
		/** A reminder of a loan: each one its own event. */
		LoanReminded: { payload: {}, backlinks: { loan: "BookLoaned" }, oneFactPer: "occurrence" },
	},
})

const { Command, Filter, Id, Query, Requirement, refuse, Rule } = Model.kit(registry)

// ============================================================================
// Queries, rules and commands
// ============================================================================

/** The open loans of a book: its loans less those returned. */
const OpenLoans = Query.make("OpenLoans", {
	description: "The open loans of a book: its loans less those returned.",
	params: { book: Id("BookAdded") },
	sources: ({ book }) =>
		Filter.or(
			Filter.tag("BookLoaned").tracesTo(book, { via: "book" }),
			Filter.tag("BookReturned").tracesTo(book, { via: "loan.book" })
		),
	fold: (f) => f.reduce(0, (open, event) => (event.tag === "BookLoaned" ? open + 1 : open - 1)),
	bound: { events: 1_000 },
})

/** A loan's returns, counted. */
const LoanReturns = Query.make("LoanReturns", {
	description: "How many times a loan was returned.",
	params: { loan: Id("BookLoaned") },
	sources: ({ loan }) => Filter.tag("BookReturned").tracesTo(loan, { via: "loan" }),
	fold: (f) => f.count(),
})

/** A loan's state: returned, or open again once its return is reopened. */
const LoanState = Query.make("LoanState", {
	description: "A loan's state: returned, or open again once its return is reopened.",
	params: { loan: Id("BookLoaned") },
	sources: ({ loan }) =>
		Filter.or(
			Filter.tag("BookReturned").tracesTo(loan, { via: "loan" }),
			Filter.tag("ReturnReopened").tracesTo(loan, { via: "loan" })
		),
	fold: (f) => f.reduce<"Open" | "Returned">("Open", (_, event) => (event.tag === "BookReturned" ? "Returned" : "Open")),
	bound: { events: 10 },
})

const OneOpenLoanPerBook = Rule.always("OneOpenLoanPerBook", {
	over: OpenLoans,
	forEach: "BookAdded",
	holds: (open) => open <= 1,
	underMerge: "needsCoordination",
})

const AReturnedLoanStaysReturned = Rule.stable("AReturnedLoanStaysReturned", {
	over: LoanState,
	forEach: "BookLoaned",
	holds: ({ before, after }) => before !== "Returned" || after === "Returned",
	underMerge: "holds",
})

const BookIsAvailable = Requirement.make("BookIsAvailable", {
	over: OpenLoans,
	holds: (open) => open === 0,
	otherwise: refuse("BookOnLoan", "This book is on loan."),
})

const LoanIsOpen = Requirement.make("LoanIsOpen", {
	over: LoanReturns,
	holds: (returns) => returns === 0,
	otherwise: refuse("LoanAlreadyReturned", "This loan was already returned."),
})

const LoanBook = Command.make("LoanBook", {
	description: "Lends a book with no open loan to a member.",
	offline: false,
	input: { book: Id.existing("BookAdded"), member: Id.existing("MemberRegistered") },
	requires: (input) => [BookIsAvailable.for({ book: input.book })],
	emits: ["BookLoaned"],
	handle: (input, chain) =>
		chain.add("loan", { tag: "BookLoaned", payload: {}, backlinks: { book: input.book, member: input.member } }),
})

const ReturnBook = Command.make("ReturnBook", {
	description: "Returns a loan, once.",
	offline: false,
	input: { loan: Id.existing("BookLoaned") },
	requires: (input) => [LoanIsOpen.for({ loan: input.loan })],
	emits: ["BookReturned"],
	handle: (input, chain) => chain.add("return", { tag: "BookReturned", payload: {}, backlinks: { loan: input.loan } }),
})

const RecommendBook = Command.make("RecommendBook", {
	description: "Records a member's recommendation of a book.",
	offline: false,
	input: { book: Id.existing("BookAdded"), member: Id.existing("MemberRegistered") },
	emits: ["BookRecommended"],
	handle: (input, chain) =>
		chain.add("recommended", { tag: "BookRecommended", payload: {}, backlinks: { book: input.book, member: input.member } }),
})

const RemindLoan = Command.make("RemindLoan", {
	description: "Reminds the member of a loan.",
	offline: false,
	input: { loan: Id.existing("BookLoaned") },
	emits: ["LoanReminded"],
	handle: (input, chain) => chain.add("reminded", { tag: "LoanReminded", payload: {}, backlinks: { loan: input.loan } }),
})

/** Lends a book with no requirement: only a reaction runs it. */
const LendBook = Command.make("LendBook", {
	description: "Lends a book to a member, whatever its loans.",
	offline: false,
	input: { book: Id.existing("BookAdded"), member: Id.existing("MemberRegistered") },
	emits: ["BookLoaned"],
	handle: (input, chain) =>
		chain.add("loan", { tag: "BookLoaned", payload: {}, backlinks: { book: input.book, member: input.member } }),
})

/** Reopens a returned loan with no requirement: only a reaction runs it. */
const ReopenReturn = Command.make("ReopenReturn", {
	description: "Opens a returned loan again.",
	offline: false,
	input: { loan: Id.existing("BookLoaned") },
	emits: ["ReturnReopened"],
	handle: (input, chain) => chain.add("reopened", { tag: "ReturnReopened", payload: {}, backlinks: { loan: input.loan } }),
})

// ============================================================================
// Reactions
// ============================================================================

/** The stored events of `tag`, in the store's order. */
const stored = (tag: "BookLoaned" | "MemberRegistered") =>
	Effect.flatMap(EventStore, (store) => Stream.runCollect(store.query(Filter.tag(tag)))).pipe(
		Effect.map((events) => Array.from(events as Iterable<any>))
	)

/** On a return, lends the book to the first member, in the store's order, other than the returned loan's. */
const LendOnReturn = Reaction.make("LendOnReturn", {
	on: Filter.tag("BookReturned"),
	run: (returned: any) =>
		Effect.gen(function* () {
			const loan = (yield* stored("BookLoaned")).find((event) => event.id === returned.backlinks.loan)
			const other = (yield* stored("MemberRegistered")).find((member) => member.id !== loan.backlinks.member)
			return yield* Commands.run(LendBook, { book: loan.backlinks.book, member: other.id })
		}),
})

/** On a return, opens its loan again. */
const ReopenOnReturn = Reaction.make("ReopenOnReturn", {
	on: Filter.tag("BookReturned"),
	run: (returned: any) => Commands.run(ReopenReturn, { loan: returned.backlinks.loan }),
})

/** On a recommendation, lends the book to the member who recommended it. */
const LendRecommended = Reaction.make("LendRecommended", {
	on: Filter.tag("BookRecommended"),
	run: (recommended: any) =>
		Commands.run(LendBook, { book: recommended.backlinks.book, member: recommended.backlinks.member }),
})

/** On a reminder, reminds again: it keeps setting itself off. */
const RemindAgain = Reaction.make("RemindAgain", {
	on: Filter.tag("LoanReminded"),
	run: (reminded: any) => Commands.run(RemindLoan, { loan: reminded.backlinks.loan }),
})

// ============================================================================
// The setup, the models and the options
// ============================================================================

/** One book, three members (Mary, Bob, Ann), and Mary's open loan of the book. */
const setup = Effect.asVoid(
	Effect.flatMap(EventStore, (store) =>
		store.append(
			DraftEventChain.make(registry)
				.add("book", { tag: "BookAdded", payload: { title: "Seeing Like a State", isbn: "978-0300078152" }, backlinks: {} })
				.add("mary", { tag: "MemberRegistered", payload: { name: "Mary" }, backlinks: {} })
				.add("bob", { tag: "MemberRegistered", payload: { name: "Bob" }, backlinks: {} })
				.add("ann", { tag: "MemberRegistered", payload: { name: "Ann" }, backlinks: {} })
				.add("loan", (ctx) => ({ tag: "BookLoaned", payload: {}, backlinks: { book: ctx.refs.book, member: ctx.refs.mary } }))
		)
	)
)

/** Loans and returns, with one rule. */
const Lending = Model.make("Lending", {
	events: registry,
	commands: [LoanBook, ReturnBook],
	queries: [OpenLoans],
	rules: [OneOpenLoanPerBook],
})

/** Loans and returns, with the stable rule over a loan's state. */
const Returns = Model.make("Returns", {
	events: registry,
	commands: [LoanBook, ReturnBook],
	queries: [LoanState],
	rules: [AReturnedLoanStaysReturned],
})

/** Loans, returns and recommendations: no rule reads a recommendation. */
const Recommending = Model.make("Recommending", {
	events: registry,
	commands: [LoanBook, ReturnBook, RecommendBook],
	queries: [OpenLoans],
	rules: [OneOpenLoanPerBook],
})

/** Reminders alone. */
const Reminding = Model.make("Reminding", { events: registry, commands: [RemindLoan], queries: [], rules: [] })

/** Small bounds, the search three steps deep and sequential. */
const verifyOptions = {
	setup,
	footprintSetup: setup,
	seed: 1,
	search: { depth: 3, staleness: 0 },
	replicas: { count: 2, schedules: 2, steps: 4 },
	walks: { count: 4, length: 4 },
	orders: { histories: 3, maxEvents: 8 },
	storeLaws: { histories: 3, maxEvents: 8 },
} satisfies Verify.ModelOptions

// ============================================================================
// Reading steps
// ============================================================================

type Steps = ReadonlyArray<Explore.Step>

/** The reaction a step ran and the event that set it off; `undefined` for a command's step. */
const reactionOf = (step: Explore.Step): { readonly name: string; readonly event: { readonly id: string; readonly tag: string } } | undefined =>
	(step.plan as any).reaction

/** What ran at each step: the command's name, or the reaction's. */
const namesOf = (steps: Steps): ReadonlyArray<string> => steps.map((step) => reactionOf(step)?.name ?? step.plan.command)

/** The ids of the events a step's outcome appended. */
const idsOf = (step: Explore.Step): ReadonlyArray<string> =>
	step.outcome._tag === "Accepted" ? step.outcome.events.map((event) => event.id) : []

/** Where in `steps` the event `id` was appended, or -1. */
const emittedAt = (steps: Steps, id: string): number => steps.findIndex((step) => idsOf(step).includes(id))

/** Every event id in the store, in its order. */
const storedIds = Effect.flatMap(EventStore, (store) => Stream.runCollect(store.query(Filter.or(
	Filter.tag("BookAdded"),
	Filter.tag("MemberRegistered"),
	Filter.tag("BookLoaned"),
	Filter.tag("BookReturned"),
	Filter.tag("BookRecommended"),
	Filter.tag("ReturnReopened"),
	Filter.tag("LoanReminded")
)))).pipe(Effect.map((events) => Array.from(events as Iterable<any>).map((event) => event.id as string)))

/**
 * Whether a line of `text` that names `reaction` also names the event that set it off: its tag, or the alias the
 * text binds that event to (`br1: "BookReturned"` in a story, `br1 · BookReturned` in a DAG). A step printed like a
 * command's, with nothing of its trigger on it, does not.
 */
const namesTrigger = (text: string, reaction: string, tag: string): boolean => {
	const aliases = [...text.matchAll(new RegExp(`([A-Za-z_$][\\w$]*)"?\\s*[:·]\\s*"?${tag}\\b`, "g"))].map((match) => match[1]!)
	return text
		.split("\n")
		.some((line) => line.includes(reaction) && (line.includes(tag) || aliases.some((alias) => new RegExp(`\\b${alias}\\b`).test(line))))
}

// ============================================================================
// Tests
// ============================================================================

describe("#232: reactions in the command explorer", () => {
	it.effect("#232: a rule broken only by a reaction's event is found, and the counterexample names the reaction", () =>
		Effect.gen(function* () {
			// An always rule: Mary's loan returned, Ann borrows the book, then the reaction lends it to Bob.
			const lending = yield* Effect.flip(Verify.model(Lending, { ...verifyOptions, reactions: [LendOnReturn] }))
			expect(lending._tag).toBe("ModelUnverified")
			const broken = lending.report.counterexamples.find((found) => found.rule === "OneOpenLoanPerBook")
			expect(broken).toBeDefined()
			const history = broken!.counterexample.history
			// Shrunk: no step could be dropped, since each of the three is needed.
			expect(namesOf(history)).toEqual(["ReturnBook", "LoanBook", "LendOnReturn"])
			expect(reactionOf(history[2]!)?.event).toEqual({ id: idsOf(history[0]!)[0], tag: "BookReturned" })
			// Its text and its DAG name the reaction and, on the same line, the event that set it off.
			for (const text of [broken!.story, broken!.mermaid]) expect(namesTrigger(text, "LendOnReturn", "BookReturned")).toBe(true)

			// A stable rule: the reaction reopens the loan just returned.
			const returns = yield* Effect.flip(Verify.model(Returns, { ...verifyOptions, reactions: [ReopenOnReturn] }))
			const reopened = returns.report.counterexamples.find((found) => found.rule === "AReturnedLoanStaysReturned")
			expect(reopened).toBeDefined()
			const steps = reopened!.counterexample.history
			expect(namesOf(steps)).toEqual(["ReturnBook", "ReopenOnReturn"])
			expect(reactionOf(steps[1]!)?.event).toEqual({ id: idsOf(steps[0]!)[0], tag: "BookReturned" })
			for (const text of [reopened!.story, reopened!.mermaid]) expect(namesTrigger(text, "ReopenOnReturn", "BookReturned")).toBe(true)
		})
	)

	it.effect("#232: other commands run between an event and its reaction", () =>
		Effect.gen(function* () {
			const reactions = [LendOnReturn]
			const explored = yield* Explore.run(Lending, { setup, reactions, depth: 3 })
			const reacted = explored.sequences.flatMap((steps) =>
				steps.flatMap((step, at) => {
					const reaction = reactionOf(step)
					return reaction === undefined ? [] : [{ steps, at, trigger: emittedAt(steps, reaction.event.id) }]
				})
			)
			expect(reacted.length).toBeGreaterThan(0)
			// The reaction right after its event, and after another command in between.
			expect(reacted.some(({ at, trigger }) => trigger >= 0 && trigger === at - 1)).toBe(true)
			expect(
				reacted.some(({ steps, at, trigger }) => trigger >= 0 && steps.slice(trigger + 1, at).some((step) => reactionOf(step) === undefined))
			).toBe(true)

			// A rule broken only by the second order is found.
			const failed = yield* Effect.flip(Rules.check(Lending, { setup, reactions, depth: 3 }))
			expect(failed._tag).toBe("RuleBroken")
			const verdict = (failed as Rules.RuleBroken).report.results.find((result) => result.rule === "OneOpenLoanPerBook")!.verdict
			expect(verdict._tag).toBe("Broken")
			const history = verdict._tag === "Broken" ? verdict.counterexample.history : []
			let last = -1
			for (const [at, step] of history.entries()) if (reactionOf(step)?.name === "LendOnReturn") last = at
			expect(last).toBeGreaterThan(0)
			const trigger = emittedAt(history, reactionOf(history[last]!)!.event.id)
			expect(history.slice(trigger + 1, last).some((step) => reactionOf(step) === undefined)).toBe(true)

			// Each event is given to a reaction at most twice in a sequence; the second time, the store is the same.
			let twice = 0
			for (const steps of explored.sequences) {
				const given = new Map<string, Array<number>>()
				for (const [at, step] of steps.entries()) {
					const reaction = reactionOf(step)
					if (reaction === undefined) continue
					const key = `${reaction.name} ${reaction.event.id}`
					given.set(key, [...(given.get(key) ?? []), at])
				}
				for (const ats of given.values()) {
					expect(ats.length).toBeLessThanOrEqual(2)
					if (ats.length < 2) continue
					twice++
					const second = ats[1]!
					const before = yield* Explore.replay(Lending, steps.slice(0, second), storedIds, { setup, reactions })
					const after = yield* Explore.replay(Lending, steps.slice(0, second + 1), storedIds, { setup, reactions })
					expect(after).toEqual(before)
				}
			}
			expect(twice).toBeGreaterThan(0)

			// A reaction's run is one step of the depth.
			expect(explored.sequences.every((steps) => steps.length <= 3)).toBe(true)
			expect(
				explored.sequences.some((steps) => steps.length === 3 && reactionOf(steps[2]!) !== undefined)
			).toBe(true)
		})
	)

	it.effect("#232: a command that matters only through a reaction is not skipped", () =>
		Effect.gen(function* () {
			// With the reaction: RecommendBook is explored, and Bob's recommendation lends him the book Mary holds.
			const failed = yield* Effect.flip(Rules.check(Recommending, { setup, reactions: [LendRecommended], depth: 2 }))
			expect(failed._tag).toBe("RuleBroken")
			const report = (failed as Rules.RuleBroken).report
			expect(report.skipped).not.toContain("RecommendBook")
			const verdict = report.results.find((result) => result.rule === "OneOpenLoanPerBook")!.verdict
			expect(verdict._tag).toBe("Broken")
			expect(verdict._tag === "Broken" ? namesOf(verdict.counterexample.history) : []).toEqual([
				"RecommendBook",
				"LendRecommended",
			])

			// Without the reaction, the same command is skipped, and the rule holds.
			const without = yield* Rules.check(Recommending, { setup, depth: 2 })
			expect(without.skipped).toContain("RecommendBook")
		})
	)

	it.effect("#232: a search with reactions is the same every time", () =>
		Effect.gen(function* () {
			const first = yield* Explore.run(Lending, { setup, reactions: [LendOnReturn], depth: 3 })
			const second = yield* Explore.run(Lending, { setup, reactions: [LendOnReturn], depth: 3 })
			expect(second.sequences).toEqual(first.sequences)
			const withReaction = first.sequences.filter((steps) => steps.some((step) => reactionOf(step) !== undefined))
			expect(withReaction.length).toBeGreaterThan(0)

			const walked = yield* Explore.walk(Lending, { setup, reactions: [LendOnReturn], seed: 7, walks: 20, depth: 6 })
			const again = yield* Explore.walk(Lending, { setup, reactions: [LendOnReturn], seed: 7, walks: 20, depth: 6 })
			expect(again.sequences).toEqual(walked.sequences)
			expect(walked.sequences.some((steps) => steps.some((step) => reactionOf(step) !== undefined))).toBe(true)

			// A replay of a sequence with a reaction's step stores the ids the search saw.
			const setupIds = yield* Explore.replay(Lending, [], storedIds, { setup })
			for (const steps of withReaction.slice(0, 10)) {
				const seen = [...new Set(steps.flatMap(idsOf))]
				const replayed = yield* Explore.replay(Lending, steps, storedIds, { setup, reactions: [LendOnReturn] })
				expect(replayed.filter((id: string) => !setupIds.includes(id))).toEqual(seen.filter((id) => !setupIds.includes(id)))
			}

			// A reaction that keeps setting itself off ends at the depth, or at the budget, which the result says.
			const deep = yield* Explore.run(Reminding, { setup, reactions: [RemindAgain], depth: 4 })
			expect(deep.truncated).toBe(false)
			expect(deep.sequences.every((steps) => steps.length <= 4)).toBe(true)
			expect(deep.sequences.map(namesOf)).toContainEqual(["RemindLoan", "RemindAgain", "RemindAgain", "RemindAgain"])
			const cut = yield* Explore.run(Reminding, { setup, reactions: [RemindAgain], depth: 40, budget: 25 })
			expect(cut.truncated).toBe(true)
			expect(cut.sequences.length).toBeLessThanOrEqual(25)
		})
	)

	it.effect("#232: without reactions the same model passes", () =>
		Effect.gen(function* () {
			const passed = yield* Verify.model(Lending, verifyOptions)
			expect(passed.report.passed).toBe(true)
			expect(passed.counterexamples).toEqual([])
		})
	)
})

// ============================================================================
// Beyond the criteria: shrinking, replay order, a story's reaction step
// ============================================================================

/** On a return, lends the book to the returned loan's member again, through `LoanBook`: refused while it is on loan. */
const LoanAgainOnReturn = Reaction.make("LoanAgainOnReturn", {
	on: Filter.tag("BookReturned"),
	run: (returned: any) =>
		Effect.gen(function* () {
			const loan = (yield* stored("BookLoaned")).find((event) => event.id === returned.backlinks.loan)
			return yield* Commands.run(LoanBook, { book: loan.backlinks.book, member: loan.backlinks.member })
		}),
})

/** The sequence of `exploration` whose steps ran `names`, a `LoanBook` among them lending to `member` (its pick). */
const sequenceOf = (exploration: Explore.Exploration, names: ReadonlyArray<string>, member: number): Steps =>
	exploration.sequences.find(
		(steps) =>
			JSON.stringify(namesOf(steps)) === JSON.stringify(names) &&
			steps.every((step) => step.plan.command !== "LoanBook" || step.plan.picks["member"] === member)
	)!

describe("#232: reaction steps beyond the criteria", () => {
	it.effect("a shrunk counterexample drops a second delivery and keeps the reaction with its trigger", () =>
		Effect.gen(function* () {
			const explored = yield* Explore.run(Lending, { setup, reactions: [LendOnReturn], depth: 4, staleness: 0 })
			// Ann borrows the book after Mary's return, the reaction lends it to Bob, and is given the return again.
			const history = sequenceOf(explored, ["ReturnBook", "LoanBook", "LendOnReturn", "LendOnReturn"], 2)
			expect(history).toBeDefined()
			expect(idsOf(history[3]!)).toEqual([])
			const failure = yield* Explore.replay(Lending, history, Rules.failuresHere(Lending.rules, registry), { setup, reactions: [LendOnReturn] })
			const shrunk = yield* Shrink.counterexample(Lending, "OneOpenLoanPerBook", { ...failure[0]!, history }, {
				setup,
				reactions: [LendOnReturn],
			})
			expect(shrunk.from).toBe(4)
			expect(namesOf(shrunk.counterexample.history)).toEqual(["ReturnBook", "LoanBook", "LendOnReturn"])
			const [returned, , reacted] = shrunk.counterexample.history
			expect(reactionOf(reacted!)?.event).toEqual({ id: idsOf(returned!)[0], tag: "BookReturned" })
		})
	)

	it.effect("a replay runs a reaction's step where the sequence puts it", () =>
		Effect.gen(function* () {
			const reactions = [LendOnReturn]
			const explored = yield* Explore.run(Lending, { setup, reactions, depth: 3, staleness: 0 })
			const loans = Effect.map(storedIds, (ids) => ids.length)
			// Right after the return, the reaction lends the book to Bob, and Ann's loan is refused.
			const first = sequenceOf(explored, ["ReturnBook", "LendOnReturn", "LoanBook"], 2)
			expect(first[2]!.outcome._tag).toBe("Refused")
			// After Ann's loan, the reaction lends it to Bob as well: one event more in the store.
			const later = sequenceOf(explored, ["ReturnBook", "LoanBook", "LendOnReturn"], 2)
			expect(later.every((step) => step.outcome._tag === "Accepted")).toBe(true)
			const options = { setup, reactions }
			expect((yield* Explore.replay(Lending, later, loans, options)) - (yield* Explore.replay(Lending, first, loans, options))).toBe(1)
			// A reaction the options do not hold is a defect, named.
			const missing = yield* Effect.exit(Explore.replay(Lending, later, loans, { setup }))
			expect(String(missing)).toContain('no reaction "LendOnReturn"')
		})
	)

	it.effect("a counterexample's story keeps the ids of an occurrence and of the reaction it sets off", () =>
		Effect.gen(function* () {
			const explored = yield* Explore.run(Reminding, { setup, reactions: [RemindAgain], depth: 2 })
			const steps = explored.sequences.find((found) => JSON.stringify(namesOf(found)) === JSON.stringify(["RemindLoan", "RemindAgain"]))!
			const found = yield* Story.fromCounterexample(Reminding, steps, { setup, reactions: [RemindAgain] })
			expect(found.played.problem).toBeUndefined()
			expect(found.played.steps.map(idsOf)).toEqual(steps.map(idsOf))
			expect(found.text).toContain(".react(RemindAgain, ")
		})
	)

	it.effect("a story runs a reaction on an event, twice, and asserts a refusal", () =>
		Effect.gen(function* () {
			/** The setup's events, named. */
			const given = (chain: any) =>
				chain
					.add("book", { tag: "BookAdded", payload: { title: "Seeing Like a State", isbn: "978-0300078152" }, backlinks: {} })
					.add("mary", { tag: "MemberRegistered", payload: { name: "Mary" }, backlinks: {} })
					.add("bob", { tag: "MemberRegistered", payload: { name: "Bob" }, backlinks: {} })
					.add("ann", { tag: "MemberRegistered", payload: { name: "Ann" }, backlinks: {} })
					.add("loan", (ctx: any) => ({ tag: "BookLoaned", payload: {}, backlinks: { book: ctx.refs.book, member: ctx.refs.mary } }))
			const played = yield* Story.play(
				Story.make(Lending)
					.given(given)
					.when(Lending.commands.ReturnBook, { loan: Story.ref("loan") })
					.then({ returned: "BookReturned" })
					.react(LendOnReturn, Story.ref("returned"))
					.then({ bobs: "BookLoaned" })
					// The same event given again appends nothing: its command drafts the same loan.
					.react(LendOnReturn, Story.ref("returned"))
					.then([])
					.react(LoanAgainOnReturn, Story.ref("returned"))
					.refused("BookOnLoan")
			)
			expect(played.problem).toBeUndefined()
			expect(namesOf(played.steps)).toEqual(["ReturnBook", "LendOnReturn", "LendOnReturn", "LoanAgainOnReturn"])
			expect(played.steps.map((step) => step.outcome._tag)).toEqual(["Accepted", "Accepted", "Accepted", "Refused"])
			expect(reactionOf(played.steps[3]!)?.event).toEqual({ id: played.refs.get("returned"), tag: "BookReturned" })
			// A reaction's step on an event no one named stops the story, and says so.
			const unnamed = yield* Story.play(Story.make(Lending).given(setup).react(LendOnReturn, Story.ref("nothing")))
			expect(unnamed.problem?.reason).toContain('no event named "nothing"')
		})
	)

	it.effect("a setup's event sets a reaction off only with from: \"beginning\"", () =>
		Effect.gen(function* () {
			/** Notes each loan; `from` is where a first start begins. */
			const noteLoan = (from: "next" | "beginning") =>
				Reaction.make("NoteLoan", { on: Filter.tag("BookLoaned"), from, run: () => Effect.void })
			// Mary's loan is the setup's: no step appended it.
			const onSetup = (exploration: Explore.Exploration) =>
				exploration.sequences.some((steps) =>
					steps.some((step) => reactionOf(step)?.event.tag === "BookLoaned" && emittedAt(steps, reactionOf(step)!.event.id) === -1)
				)
			expect(onSetup(yield* Explore.run(Lending, { setup, reactions: [noteLoan("beginning")], depth: 1 }))).toBe(true)
			expect(onSetup(yield* Explore.run(Lending, { setup, reactions: [noteLoan("next")], depth: 2 }))).toBe(false)

			// Skipping: no command emits BookAdded, so only the setup's book can set this reaction off.
			const noteBook = (from: "next" | "beginning") =>
				Reaction.make("NoteBook", { on: Filter.tag("BookAdded"), from, run: () => Effect.void })
			const kept = yield* Rules.evaluate(Recommending, { setup, reactions: [noteBook("beginning")], depth: 1 })
			expect(kept.skipped).not.toContain("RecommendBook")
			const skipped = yield* Rules.evaluate(Recommending, { setup, reactions: [noteBook("next")], depth: 1 })
			expect(skipped.skipped).toContain("RecommendBook")
		})
	)

	it.effect("Verify.model says the check under merge leaves the reactions out", () =>
		Effect.gen(function* () {
			const failed = yield* Effect.flip(Verify.model(Lending, { ...verifyOptions, reactions: [LendOnReturn] }))
			expect(failed.report.text).toMatch(/reactions under merge\s+the replicas run commands only/)
			const passed = yield* Verify.model(Lending, verifyOptions)
			expect(passed.text).not.toContain("reactions under merge")
		})
	)

	it.effect("a reaction that starts a second command for one event is a defect, named", () =>
		Effect.gen(function* () {
			/** Lends a returned book to Bob, then to Ann: two commands for one event. */
			const LendTwice = Reaction.make("LendTwice", {
				on: Filter.tag("BookReturned"),
				run: (returned: any) =>
					Effect.gen(function* () {
						const loan = (yield* stored("BookLoaned")).find((event) => event.id === returned.backlinks.loan)
						const [, bob, ann] = yield* stored("MemberRegistered")
						yield* Commands.run(LendBook, { book: loan.backlinks.book, member: bob.id })
						yield* Commands.run(LendBook, { book: loan.backlinks.book, member: ann.id })
					}),
			})
			const exit = yield* Effect.exit(
				Story.play(
					Story.make(Lending)
						.given((chain: any) =>
							chain
								.add("book", { tag: "BookAdded", payload: { title: "Seeing Like a State", isbn: "978-0300078152" }, backlinks: {} })
								.add("mary", { tag: "MemberRegistered", payload: { name: "Mary" }, backlinks: {} })
								.add("bob", { tag: "MemberRegistered", payload: { name: "Bob" }, backlinks: {} })
								.add("ann", { tag: "MemberRegistered", payload: { name: "Ann" }, backlinks: {} })
								.add("loan", (ctx: any) => ({ tag: "BookLoaned", payload: {}, backlinks: { book: ctx.refs.book, member: ctx.refs.mary } }))
						)
						.when(Lending.commands.ReturnBook, { loan: Story.ref("loan") })
						.then({ returned: "BookReturned" })
						.react(LendTwice, Story.ref("returned"))
						.then(["BookLoaned", "BookLoaned"])
				)
			)
			expect(String(exit)).toContain("Reaction LendTwice started the command LendBook after LendBook for one event")
		})
	)
})
