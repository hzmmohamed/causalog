/**
 * The library with a rule (#206, `causalog inspect --verify`): a module
 * exporting one `Model`, as `inspect` is given one, and the options `Verify`
 * runs it with (`verify`). The always rule `OneOpenLoanPerBook` holds because
 * `LoanBook` requires the book on the shelf; {@link withShelfRule} builds the
 * same model with a weakened shelf rule (`fixture-rules-weakened.ts`), which
 * lets a second loan through and breaks it.
 */
import { Effect } from "effect"
import { EventStore, Model, Requirement, Rule } from "causalog"
import { DraftEventChain } from "causalog/store"

import { libraryRegistry } from "./fixture.js"

const { Command, Query, Filter, Id } = Model.kit(libraryRegistry)

/** A book's open loans: its loans less those returned. */
export const OpenLoans = Query.make("OpenLoans", {
	description: "A book's open loans: its loans less those returned.",
	params: { book: Id("BookAdded") },
	sources: ({ book }) =>
		Filter.or(
			Filter.tag("BookLoaned").tracesTo(book, { via: "book" }),
			Filter.tag("BookReturned").tracesTo(book, { via: "loan.book" })
		),
	fold: (f) => f.reduce(0, (open, event) => (event.tag === "BookLoaned" ? open + 1 : open - 1)),
	bound: { events: 1_000 },
})

/** The shelf rule `LoanBook` requires, at most `open` open loans before a loan: 0 keeps the rule, 1 weakens it. */
const shelfRule = (open: number) =>
	Requirement.make(libraryRegistry, "Book on the shelf", {
		over: OpenLoans,
		holds: (loans) => loans <= open,
		otherwise: Requirement.refuse("BookAlreadyLoaned", "This book is on loan."),
		description: "The book has no open loan.",
	})

const loanBook = (open: number) => {
	const onShelf = shelfRule(open)
	return Command.make("LoanBook", {
		description: "Loan a book to a member.",
		offline: false,
		input: { book: Id.existing("BookAdded"), member: Id.existing("MemberRegistered") },
		requires: (input) => [onShelf.for({ book: input.book })],
		emits: ["BookLoaned"],
		handle: (input, chain) =>
			chain.add("loan", { tag: "BookLoaned", payload: {}, backlinks: { book: input.book, member: input.member } }),
	})
}

/** A book has at most one open loan. */
export const OneOpenLoanPerBook = Rule.always("OneOpenLoanPerBook", {
	over: OpenLoans,
	forEach: "BookAdded",
	holds: (open) => open <= 1,
	underMerge: "needsCoordination",
})

/** The library whose `LoanBook` lets a loan through while the book has at most `open` open loans. */
export const withShelfRule = (open: number) =>
	Model.make("Library", {
		events: libraryRegistry,
		commands: [loanBook(open)],
		queries: [OpenLoans],
		rules: [OneOpenLoanPerBook],
	})

/** The library as it should be: the rule holds. */
export const library = withShelfRule(0)

/** One book and two members. */
const setup = Effect.gen(function* () {
	const store = yield* EventStore
	yield* store.append(
		DraftEventChain.create(libraryRegistry)
			.add("book", { tag: "BookAdded", payload: { title: "Dune" }, backlinks: {} })
			.add("ada", { tag: "MemberRegistered", payload: { name: "Ada" }, backlinks: {} })
			.add("bob", { tag: "MemberRegistered", payload: { name: "Bob" }, backlinks: {} })
	)
})

/** The options `Verify.model` runs the module's model with: small bounds. */
export const verify = {
	setup,
	budget: "small" as const,
	search: { depth: 3, staleness: 1 },
	replicas: { count: 3, schedules: 4, steps: 8 },
	walks: { count: 8, length: 5 },
	seed: 1,
	orders: { histories: 6, maxEvents: 7 },
	storeLaws: { histories: 6, maxEvents: 8 },
}
