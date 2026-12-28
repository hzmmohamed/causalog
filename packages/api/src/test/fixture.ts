/**
 * The library fixture: books and members, a loan of a book to a member, and
 * the rule that a book on loan cannot be loaned again, a condition on the
 * `OpenLoans` query (Q04). `ReturnBook` is in the model but no `Api` of the
 * tests exposes it. `JoinLibrary` registers the member running it: it reads
 * the `LibraryActor`.
 */
import { Effect, Schema as S } from "effect"
import { Actor, Model, Registry } from "causalog"

import type { EventId } from "causalog"

export const libraryRegistry = Registry.define({
	Test: {
		BookAdded: { payload: { title: S.String }, oneFactPer: ["title"] },
		MemberRegistered: { payload: { name: S.String }, oneFactPer: ["name"] },
		BookLoaned: {
			payload: {},
			backlinks: { book: "BookAdded", member: "MemberRegistered" },
			oneFactPer: ["book", "member"],
		},
		BookReturned: { payload: {}, backlinks: { loan: "BookLoaned" }, oneFactPer: ["loan"] },
	},
})

/** Who runs a command of the library: a member, by name. */
export class LibraryActor extends Actor.Service<LibraryActor>()("LibraryActor", { app: S.Struct({ name: S.String }) }) {}

const { Command, Query, Filter, Id, Requirement, refuse } = Model.kit(libraryRegistry)

/** A book's loans that have not been returned. */
export const OpenLoans = Query.make("OpenLoans", {
	description: "A book's loans that have not been returned.",
	params: { book: Id("BookAdded") },
	sources: ({ book }) => Filter.tag("BookLoaned", "BookReturned").tracesTo(book, { anyRole: "BookAdded" }),
	fold: (f) =>
		f.reduce<ReadonlyArray<EventId<"BookLoaned">>>([], (open, event) =>
			event.tag === "BookLoaned"
				? [...open, event.id]
				: open.filter((loan) => loan !== event.backlinks.loan)
		),
})

/** One open loan per book: a condition on `OpenLoans` (Q04). */
const BookOnShelf = Requirement.make("Book on the shelf", {
	over: OpenLoans,
	holds: (loans) => loans.length === 0,
	otherwise: refuse("BookAlreadyLoaned", "This book is on loan."),
	description: "The book has no open loan.",
})

export const AddBook = Command.make("AddBook", {
	description: "Add a book, with the member who brought it.",
	offline: true,
	input: { title: S.String, member: S.String },
	emits: ["BookAdded", "MemberRegistered"],
	handle: (input, chain) =>
		chain
			.add("book", { tag: "BookAdded", payload: { title: input.title }, backlinks: {} })
			.add("member", { tag: "MemberRegistered", payload: { name: input.member }, backlinks: {} }),
})

export const LoanBook = Command.make("LoanBook", {
	description: "Loan a book to a member.",
	offline: false,
	input: { book: S.String, member: S.String },
	requires: (input) => [BookOnShelf.for({ book: input.book as EventId<"BookAdded"> })],
	emits: ["BookLoaned"],
	handle: (input, chain) =>
		chain.add("loan", {
			tag: "BookLoaned",
			payload: {},
			backlinks: {
				book: input.book as EventId<"BookAdded">,
				member: input.member as EventId<"MemberRegistered">,
			},
		}),
})

export const ReturnBook = Command.make("ReturnBook", {
	description: "Return a loaned book.",
	offline: true,
	input: { loan: S.String },
	emits: ["BookReturned"],
	handle: (input, chain) =>
		chain.add("return", {
			tag: "BookReturned",
			payload: {},
			backlinks: { loan: input.loan as EventId<"BookLoaned"> },
		}),
})

export const JoinLibrary = Command.make("JoinLibrary", {
	description: "Register the member running it.",
	offline: true,
	input: {},
	emits: ["MemberRegistered"],
	reply: S.Struct({ name: S.String }),
	handle: (_input, chain) =>
		Effect.map(Effect.service(LibraryActor), (actor) => {
			const name = actor.kind === "PERSON" ? actor.app.name : actor.kind
			return {
				chain: chain.add("member", { tag: "MemberRegistered", payload: { name }, backlinks: {} }),
				reply: { name },
			}
		}),
})

export const commands = [AddBook, LoanBook, ReturnBook, JoinLibrary] as const

export const LoansOf = Query.make("LoansOf", {
	description: "How many times a book was loaned.",
	params: { book: Id("BookAdded") },
	sources: ({ book }) => Filter.tag("BookLoaned").tracesTo(book, { via: "book" }),
	fold: (f) => f.count(),
})

export const Titles = Query.make("Titles", {
	description: "Every book's title, in the order they were added.",
	params: {},
	sources: () => Filter.tag("BookAdded"),
	fold: (f) => f.list((event) => event.payload.title),
})

export const library = Model.make("Library", {
	events: libraryRegistry,
	commands,
	queries: [LoansOf, Titles],
})
