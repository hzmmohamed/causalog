/**
 * Lending's commands, and the query and requirement they need. A command file
 * is typed by the whole registry (`./registry.js`), not by its domain's part
 * of the chain: a command's emits and its requirements' sources may name any
 * tag. Every command file's commands go into the one model's `commands` list
 * that the entry point makes (`../library-loans.ts`).
 */
import * as Model from "../../src/Model.js"
import { libraryRegistry } from "./registry.js"

// Definitions come from the registry's kit, so they are typed by it: a tag
// the registry does not hold does not compile.
const { Command, Requirement, Query, Filter, Id, refuse } = Model.kit(libraryRegistry)

// An id's type is named through the kit, never written with its tag by hand.
const LoanId = Id("BookLoaned")
type LoanId = typeof LoanId.Type

// A query: sources computed from its parameters, and a fold over them in
// `(occurredAt, id)` order. A loan is open until a return backlinks it.
export const OpenLoans = Query.make("OpenLoans", {
	description: "A book's open loans: its loans not yet returned.",
	params: { book: Id("BookAdded") },
	sources: ({ book }) => Filter.tag("BookLoaned", "BookReturned").tracesTo(book, { anyRole: "BookAdded" }),
	fold: (f) =>
		f.reduce<ReadonlyArray<LoanId>>([], (open, event) =>
			event.tag === "BookLoaned"
				? [...open, event.id]
				: open.filter((loan) => loan !== event.backlinks.loan)
		),
	bound: { events: 10_000 },
})

// A requirement is a condition on a query's answer. Its input is the query's
// parameters; the read it pins (what a concurrent command conflicts on) is
// the query's sources; a command answers it from the context it captured.
export const BookIsAvailable = Requirement.make("BookIsAvailable", {
	over: OpenLoans,
	holds: (loans) => loans.length === 0,
	otherwise: refuse("BookAlreadyLoaned", "This book is already on loan."),
})

// A command is one definition: its input (an id the store must hold is
// `Id.existing`), the requirements it checks, the tags it may append, and the
// chain it appends.
export const LoanBook = Command.make("LoanBook", {
	description: "Loans a book to a member; refused if the book is on loan.",
	offline: false,
	input: { book: Id.existing("BookAdded"), member: Id.existing("MemberRegistered") },
	requires: (input) => [BookIsAvailable.for({ book: input.book })],
	emits: ["BookLoaned"],
	handle: (input, chain) =>
		chain.add("loan", {
			tag: "BookLoaned",
			payload: {},
			backlinks: { book: input.book, member: input.member },
		}),
})

/** Lending's queries, for `Model.make`. */
export const lendingQueries = [OpenLoans] as const
