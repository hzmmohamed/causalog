/**
 * The library model the tests of `Verify`, `Story` and `Shrink` share: one
 * book and two members; loans and returns; three rules.
 */
import { Effect, Schema as S } from "effect"

import { EventStore, Model } from "causalog"
import type { Rule as RuleTypes } from "causalog"
import { DraftEventChain } from "causalog/store"
import { libraryRegistry } from "../libraryRegistry.js"

import type * as Verify from "../Verify.js"

export const registry = libraryRegistry
const { Command, Requirement, Query, Filter, Id, refuse, Rule } = Model.kit(registry)

// ============================================================================
// The fixture: one book, two members; loans and returns
// ============================================================================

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

const bookIsAvailable = Requirement.make("BookIsAvailable", {
	over: bookLoans,
	holds: (loans) => loans === 0,
	otherwise: refuse("BookAlreadyLoaned", "This book is already on loan."),
})

const loanIsOpen = Requirement.make("LoanIsOpen", {
	over: loanReturns,
	holds: (returns) => returns === 0,
	otherwise: refuse("LoanAlreadyReturned", "This loan was already returned."),
})

/** LoanBook, online only: it reads the book's loans, so two replicas cannot both decide it safely. */
export const loanBook = Command.make("LoanBook", {
	description: "Loans a book to a member; refused if it is on loan.",
	offline: false,
	input: { book: Id.existing("BookAdded"), member: Id.existing("MemberRegistered") },
	requires: (input) => [bookIsAvailable.for({ book: input.book })],
	emits: ["BookLoaned"],
	handle: (input, chain) =>
		chain.add("loan", { tag: "BookLoaned", payload: {}, backlinks: { book: input.book, member: input.member } }),
})

/** ReturnBook, offline: a return can be recorded on a disconnected device. */
export const returnBook = Command.make("ReturnBook", {
	description: "Returns a loan; refused if it was returned already.",
	offline: true,
	input: { loan: Id.existing("BookLoaned") },
	requires: (input) => [loanIsOpen.for({ loan: input.loan })],
	emits: ["BookReturned"],
	handle: (input, chain) => chain.add("return", { tag: "BookReturned", payload: {}, backlinks: { loan: input.loan } }),
})

/** RegisterMember: LoanBook's input names a member, so it stays in the search. */
export const registerMember = Command.make("RegisterMember", {
	description: "Registers a member.",
	offline: true,
	input: { name: S.String },
	emits: ["MemberRegistered"],
	handle: (input, chain) => chain.add("member", { tag: "MemberRegistered", payload: { name: input.name }, backlinks: {} }),
})

export const commands = [loanBook, returnBook, registerMember] as const

/** One book and two members, Mary and Bob. */
export const setup = Effect.gen(function* () {
	const store = yield* EventStore
	yield* store.append(
		DraftEventChain.make(registry)
			.add("book", { tag: "BookAdded", payload: { title: "Seeing Like a State", isbn: "978-0300078152" }, backlinks: {} })
			.add("mary", { tag: "MemberRegistered", payload: { name: "Mary" }, backlinks: {} })
			.add("bob", { tag: "MemberRegistered", payload: { name: "Bob" }, backlinks: {} })
	)
})

/** The setup and a loan, so ReturnBook, whose input names a loan, is probed too. */
export const probeSetup = Effect.gen(function* () {
	const store = yield* EventStore
	yield* store.append(
		DraftEventChain.make(registry)
			.add("book", { tag: "BookAdded", payload: { title: "Seeing Like a State", isbn: "978-0300078152" }, backlinks: {} })
			.add("mary", { tag: "MemberRegistered", payload: { name: "Mary" }, backlinks: {} })
			.add("loan", (ctx) => ({ tag: "BookLoaned", payload: {}, backlinks: { book: ctx.refs.book, member: ctx.refs.mary } }))
	)
})

/** The open loans of a book: its loans less those returned. */
export const OpenLoans = Query.make("OpenLoans", {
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

/** A loan's status. */
export const LoanStatus = Query.make("LoanStatus", {
	description: "A loan's status.",
	params: { loan: Id("BookLoaned") },
	sources: ({ loan }) => Filter.tag("BookReturned").tracesTo(loan, { via: "loan" }),
	fold: (f) => f.reduce<"Open" | "Returned">("Open", () => "Returned"),
	bound: { events: 10 },
})

/** Every member: no rule reads it. */
export const MemberCount = Query.make("MemberCount", {
	description: "Every member: no rule reads it.",
	params: {},
	sources: () => Filter.tag("MemberRegistered"),
	fold: (f) => f.count(),
	bound: { events: 10_000 },
})

export const OneOpenLoanPerBook = Rule.always("OneOpenLoanPerBook", {
	over: OpenLoans,
	forEach: "BookAdded",
	holds: (open) => open <= 1,
	underMerge: "needsCoordination",
})

export const AReturnedLoanStaysReturned = Rule.stable("AReturnedLoanStaysReturned", {
	over: LoanStatus,
	forEach: "BookLoaned",
	holds: ({ before, after }) => before !== "Returned" || after === "Returned",
	underMerge: "holds",
})

export const ABookCanBeLoaned = Rule.sometimes("ABookCanBeLoaned", {
	over: OpenLoans,
	forEach: "BookAdded",
	holds: (open) => open === 1,
})

export const library = (
	rules: ReadonlyArray<RuleTypes.AnyRule>,
	queries: ReadonlyArray<typeof OpenLoans | typeof LoanStatus | typeof MemberCount> = [OpenLoans, LoanStatus, MemberCount]
) => Model.make("Library", { events: registry, commands, queries, rules })

export const Library = library([OneOpenLoanPerBook, AReturnedLoanStaysReturned, ABookCanBeLoaned])

/** Small bounds: the snapshot is about the report's shape and contents, not the run's size. */
export const options = {
	setup,
	footprintSetup: probeSetup,
	seed: 1,
	search: { depth: 3, staleness: 1 },
	replicas: { count: 3, schedules: 4, steps: 8 },
	walks: { count: 8, length: 5 },
	orders: { histories: 6, maxEvents: 7 },
	storeLaws: { histories: 6, maxEvents: 8 },
} satisfies Verify.ModelOptions
