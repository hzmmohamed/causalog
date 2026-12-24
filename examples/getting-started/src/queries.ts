// Step 4 of the guide (docs-site/guide/queries.md): queries are sources and a fold.
import { Filter, Id, LoanReturned, LoansOfBook, Query } from "./commands.ts"

/** The loans a member holds, by the book's id: a walk over the DAG, no join table. */
export const LoansOfMember = Query.make("LoansOfMember", {
	description: "The loans a member took, with the book of each.",
	params: { member: Id("MemberRegistered") },
	sources: ({ member }) => Filter.tag("BookLoaned").tracesTo(member, { via: "member" }),
	fold: (f) => f.list((loan) => ({ loan: loan.id, book: loan.backlinks.book })),
	bound: { events: 1_000 },
})

/** Whether a book was ever lent: `exists` stops at the first event the sources select. */
export const EverLoaned = Query.make("EverLoaned", {
	description: "Whether a book was ever lent.",
	params: { book: Id("BookAdded") },
	sources: ({ book }) => Filter.tag("BookLoaned").tracesTo(book, { via: "book" }),
	fold: (f) => f.exists(),
	bound: { events: 1_000 },
})

/** Every query of the model: the two the requirements read, and the two above. */
export const queries = [LoansOfBook, LoanReturned, LoansOfMember, EverLoaned] as const
