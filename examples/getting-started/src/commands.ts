// Step 3 of the guide (docs-site/guide/commands.md): commands, and the requirement one of them checks.
import { Schema as S } from "effect"
import { Model } from "graph-eventstore"

import { library } from "./events.ts"

export const { Command, Requirement, Query, Filter, Id, refuse } = Model.kit(library)

// #region records
// Facts recorded from elsewhere: nothing is decided, so each command is derived from its event. Its input is the
// event's payload fields and backlinks; it appends that one event, named by the tag in camel case (`bookAdded`).
// A record decides nothing, so it checks no requirement.
export const BookAdded = Command.record("BookAdded", { offline: true })
export const MemberRegistered = Command.record("MemberRegistered", { offline: true })
// #endregion records

// #region requirement
/** A book's loans and returns: what the requirement below reads. */
export const LoansOfBook = Query.make("LoansOfBook", {
	description: "A book's loans and the returns of them.",
	params: { book: Id("BookAdded") },
	sources: ({ book }) =>
		Filter.or(
			Filter.tag("BookLoaned").tracesTo(book, { via: "book" }),
			Filter.tag("BookReturned").tracesTo(book, { via: "loan.book" })
		),
	fold: (f) =>
		f.list((event) => (event.tag === "BookLoaned" ? { loaned: event.id } : { returned: event.parents.loan })),
	bound: { events: 1_000 },
})

/** The loans in a book's history that were not returned. */
export const openLoans = (entries: ReadonlyArray<{ loaned: string } | { returned: string }>) => {
	const returned = new Set(entries.flatMap((entry) => ("returned" in entry ? [entry.returned] : [])))
	return entries.flatMap((entry) => ("loaned" in entry && !returned.has(entry.loaned) ? [entry.loaned] : []))
}

/** A condition on a query's answer, named once, with the refusal a command fails with when it does not hold. */
export const BookIsAvailable = Requirement.make("BookIsAvailable", {
	over: LoansOfBook,
	holds: (entries) => openLoans(entries).length === 0,
	otherwise: refuse("BookAlreadyLoaned", "This book is on loan."),
})

/** Whether a loan was returned: `exists` answers as soon as one event matches. */
export const LoanReturned = Query.make("LoanReturned", {
	description: "Whether a loan was returned.",
	params: { loan: Id("BookLoaned") },
	sources: ({ loan }) => Filter.tag("BookReturned").tracesTo(loan, { via: "loan" }),
	fold: (f) => f.exists(),
	bound: { events: 10 },
})

export const LoanIsOpen = Requirement.make("LoanIsOpen", {
	over: LoanReturned,
	holds: (returned) => !returned,
	otherwise: refuse("LoanAlreadyReturned", "This loan was returned already."),
})
// #endregion requirement

// #region command
/** Something is decided: the book must be available. Online only, so two desks never lend one copy twice. */
export const LoanBook = Command.make("LoanBook", {
	description: "Lends a book to a member; refused while the book is on loan.",
	offline: false,
	// An input naming an event decodes only if the store holds that event.
	input: { book: Id.existing("BookAdded"), member: Id.existing("MemberRegistered"), day: S.String },
	requires: (input) => [BookIsAvailable.for({ book: input.book })],
	emits: ["BookLoaned"],
	handle: (input, chain) =>
		chain.add("loan", {
			tag: "BookLoaned",
			payload: { day: input.day },
			backlinks: { book: input.book, member: input.member },
		}),
})

/** Offline: a desk records a return without a network; a loan returned twice is refused where it runs. */
export const ReturnBook = Command.make("ReturnBook", {
	description: "Records a loan's return; refused if it was returned already.",
	offline: true,
	input: { loan: Id.existing("BookLoaned") },
	requires: (input) => [LoanIsOpen.for({ loan: input.loan })],
	emits: ["BookReturned"],
	handle: (input, chain) => chain.add("return", { tag: "BookReturned", payload: {}, backlinks: { loan: input.loan } }),
})
// #endregion command

export const commands = [BookAdded, MemberRegistered, LoanBook, ReturnBook] as const
