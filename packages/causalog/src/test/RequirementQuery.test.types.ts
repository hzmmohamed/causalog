// Type tests for Q04: a requirement over a query takes the query's parameters
// as its input and sees the query's answer in `holds` and `detail`. Checked by
// `pnpm typecheck`.

import { Schema as S } from "effect"

import * as Model from "../Model.js"
import * as Requirement from "../Requirement.js"
import { libraryRegistry } from "./libraryFixture.js"

import type { EventIdBrand } from "../GraphNode.js"

const { Query, Filter, Id, Command, Requirement: Requirements, refuse } = Model.kit(libraryRegistry)

const LoanCount = Query.make("LoanCount", {
	description: "How many times a book was loaned.",
	params: { book: Id("BookAdded") },
	sources: ({ book }) => Filter.tag("BookLoaned").tracesTo(book, { via: "book" }),
	fold: (f) => f.count(),
})

// `holds` and `detail` see the answer and the parameters, typed.
export const NeverLoaned = Requirements.make("NeverLoaned", {
	over: LoanCount,
	holds: (count, { book }) => {
		const n: number = count
		const id: EventIdBrand<"BookAdded"> = book
		return n === 0 && id.length > 0
	},
	otherwise: refuse("BookLoanedBefore", "This book was loaned before."),
	description: "The book was never loaned.",
	detail: (count, { book }) => (count > 1 ? `${count} loans of ${book}` : new Requirement.Refused({ subjectId: book })),
})

// `fails` and `alsoRefusesWith` are gone: `detail` and `or` replace them.
Requirements.make("Old", {
	over: LoanCount,
	holds: (count) => count === 0,
	otherwise: refuse("BookLoanedBefore", "This book was loaned before."),
	// @ts-expect-error -- `fails` is `detail`, which takes the answer, then the parameters
	fails: () => new Requirement.Refused({}),
})
Requirements.make("Older", {
	over: LoanCount,
	holds: (count) => count === 0,
	otherwise: refuse("BookLoanedBefore", "This book was loaned before."),
	// @ts-expect-error -- `alsoRefusesWith` is `or`
	alsoRefusesWith: [refuse("BookReserved", "This book is reserved.")],
})

// The name and the refusal's error name stay literals.
export const neverLoanedName: "NeverLoaned" = NeverLoaned.name
export const neverLoanedError: "BookLoanedBefore" = NeverLoaned.metadata.otherwise.tag

// @ts-expect-error -- the answer is a number, not a list
Requirements.make("Wrong", { over: LoanCount, holds: (count) => count.length === 0, otherwise: refuse("E", "e") })

// @ts-expect-error -- a requirement says how it refuses: `otherwise` is required
Requirements.make("NoRefusal", { over: LoanCount, holds: (count) => count === 0 })

// The same form from `Requirement.make` with the event registry.
export const ViaRegistry = Requirement.make(libraryRegistry, "ViaRegistry", {
	over: LoanCount,
	holds: (count) => count === 0,
	otherwise: Requirement.refuse("BookLoanedBefore", "This book was loaned before."),
})

// `.for(params)` binds it to the query's parameters: an id of the wrong tag does not compile.
declare const book: EventIdBrand<"BookAdded">
declare const member: EventIdBrand<"MemberRegistered">
export const bound: Requirement.Bound<
	{ readonly book: EventIdBrand<"BookAdded"> },
	typeof libraryRegistry,
	Requirement.OverFilters<"LoanCount", typeof libraryRegistry>,
	Requirement.MetadataOf<"NeverLoaned", "BookLoanedBefore">,
	number
> = NeverLoaned.for({ book })
// @ts-expect-error -- a MemberRegistered id is not a BookAdded id
NeverLoaned.for({ book: member })
// @ts-expect-error -- the parameter is named `book`
NeverLoaned.for({ loan: book })

// A command's `requires` binds it from the input: the input's field fills the query's parameter.
Command.make("Loan", {
	description: "Loans a book.",
	offline: false,
	input: { book: Id("BookAdded"), title: S.String },
	requires: ({ book }) => [NeverLoaned.for({ book })],
	emits: [],
	handle: (_input, chain) => chain,
})

Command.make("Loan", {
	description: "Loans a book by its title.",
	offline: false,
	input: { book: Id("BookAdded"), title: S.String },
	// @ts-expect-error -- a string is not a BookAdded id
	requires: ({ title }) => [NeverLoaned.for({ book: title })],
	emits: [],
	handle: (_input, chain) => chain,
})
