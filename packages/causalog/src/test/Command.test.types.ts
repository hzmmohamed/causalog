/** @effect-diagnostics floatingEffect:skip-file */
// Type tests for AE05 (`Command.make(name, { … })`, ported from the study's
// probes, `docs/architecture/api-ergonomics/probes.ts`): each
// `@ts-expect-error` is a mistake the definition object refuses at compile
// time, and each annotated constant a type it infers. Checked by `pnpm typecheck`.

import { Context, Effect, Option, Schema as S, Stream } from "effect"

import * as Model from "../Model.js"
import * as Requirement from "../Requirement.js"
import { libraryRegistry } from "./libraryFixture.js"

import type { ErrorsOf, InputOf, ReplyOf } from "../CommandRegistry.js"
import type { CommandDefinition } from "../CommandBuilder.js"
import type { EventStore, EventStoreReader } from "../EventStore.js"
import type { EventIdBrand } from "../GraphNode.js"

const { Command, Query, Filter, Id, Requirement: Requirements } = Model.kit(libraryRegistry)

const OpenLoans = Query.make("OpenLoans", {
	description: "A book's open loans.",
	params: { book: Id("BookAdded") },
	sources: ({ book }) => Filter.tag("BookLoaned").tracesTo(book, { via: "book" }),
	fold: (f) => f.count(),
})

const BookNotOnLoan = Requirements.make("BookNotOnLoan", {
	over: OpenLoans,
	holds: (loans) => loans === 0,
	otherwise: Requirement.refuse("BookAlreadyLoaned", "This book is already on loan."),
})

const LoanBook = Command.make("LoanBook", {
	description: "Loans a book to a member; refused if it is on loan.",
	offline: false,
	input: { book: Id.existing("BookAdded"), member: Id.existing("MemberRegistered") },
	requires: (input) => [BookNotOnLoan.for({ book: input.book })],
	emits: ["BookLoaned"],
	handle: (input, chain) =>
		chain.add("loan", { tag: "BookLoaned", payload: {}, backlinks: { book: input.book, member: input.member } }),
})

const AddBook = Command.make("AddBook", {
	description: "Adds a book.",
	offline: true,
	input: { title: S.String, isbn: S.String },
	emits: ["BookAdded"],
	handle: (input, chain) => chain.add("book", { tag: "BookAdded", payload: input, backlinks: {} }),
})

const commands = Model.make("Library", { events: libraryRegistry, commands: [LoanBook, AddBook], queries: [] }).commands

// The refusals a command may give are in its type; a command without requirements has none.
export const refusals: "BookAlreadyLoaned" = null as unknown as ErrorsOf<typeof commands, "LoanBook">
export const none: never = null as unknown as ErrorsOf<typeof commands, "AddBook">
// The input is the struct of the fields; `Id.existing` is a typed id.
export const input: { readonly book: EventIdBrand<"BookAdded">; readonly member: EventIdBrand<"MemberRegistered"> } =
	null as unknown as InputOf<typeof commands, "LoanBook">
// The chain's names are the definition's; running it needs the store and nothing else.
export const named: CommandDefinition<typeof libraryRegistry, any, { readonly loan: "BookLoaned" }, undefined, never> =
	LoanBook
// `Id.existing` decodes through the store's reader; `Id` needs nothing.
export const existing: S.Codec<EventIdBrand<"BookAdded">, string, EventStoreReader> = Id.existing("BookAdded")
export const plain: S.Codec<EventIdBrand<"BookAdded">, string> = Id("BookAdded")
// @ts-expect-error -- a tag the registry does not hold
Id.existing("BookBurned")

// A service `handle` reads joins what running the command needs (as `.uses` declared it).
class Clock extends Context.Service<Clock, { readonly now: string }>()("test/Clock") {}
const Stamp = Command.make("Stamp", {
	description: "Adds a book titled by the clock.",
	offline: true,
	input: {},
	emits: ["BookAdded"],
	handle: (_input, chain) =>
		Effect.map(Effect.service(Clock), (clock) =>
			chain.add("book", { tag: "BookAdded", payload: { title: clock.now, isbn: clock.now }, backlinks: {} })
		),
})
export const needsClock: Effect.Effect<unknown, unknown, EventStore | Clock> = Stamp.execute({})
// @ts-expect-error -- without the clock, running it does not type as needing the store alone
export const storeOnly: Effect.Effect<unknown, unknown, EventStore> = Stamp.execute({})

// `reply` keeps its type: `handle` returns `{ chain, reply }`, and `execute` returns the reply.
const Tagged = Command.make("Tagged", {
	description: "Adds a book and replies with its ISBN.",
	offline: true,
	input: { title: S.String, isbn: S.String },
	emits: ["BookAdded"],
	reply: S.Struct({ isbn: S.String }),
	handle: (input, chain) => ({
		chain: chain.add("book", { tag: "BookAdded", payload: input, backlinks: {} }),
		reply: { isbn: input.isbn },
	}),
})
export const reply: { readonly isbn: string } = null as unknown as ReplyOf<{ readonly Tagged: typeof Tagged }, "Tagged">
Command.make("Tagged", {
	description: "Declares a reply but returns only the chain.",
	offline: true,
	input: { title: S.String, isbn: S.String },
	emits: ["BookAdded"],
	reply: S.Struct({ isbn: S.String }),
	// @ts-expect-error -- with `reply`, `handle` returns `{ chain, reply }`
	handle: (input, chain) => chain.add("book", { tag: "BookAdded", payload: input, backlinks: {} }),
})

// `reads`: the handler gets them by key, typed by the filter's tags.
Command.make("ReturnLatest", {
	description: "Returns a book's loan.",
	offline: true,
	input: { book: Id.existing("BookAdded") },
	reads: (input) => ({ loans: Filter.tag("BookLoaned").tracesTo(input.book, { via: "book" }) }),
	emits: ["BookReturned"],
	handle: (_input, chain, { reads }) =>
		Effect.map(Stream.runHead(reads.loans), (loan) =>
			chain.add("return", { tag: "BookReturned", payload: {}, backlinks: { loan: Option.getOrThrow(loan).id } })
		),
	// @ts-expect-error -- `advisory` names a read or a requirement, nothing else
	advisory: { other: { reason: "display" } },
})

// A command that appends nothing compiles (its handler returns the chain it was given).
export const nothing = Command.make("Nothing", {
	description: "Appends nothing.",
	offline: true,
	input: {},
	emits: [],
	handle: (_input, chain) => chain,
})

// --- Mistakes that do not compile ---------------------------------------------------------------

Command.make("Bad", {
	description: "Appends a tag it does not declare.",
	offline: true,
	input: { title: S.String },
	emits: ["BookAdded"],
	// @ts-expect-error -- MemberRegistered is not in `emits`
	handle: (input, chain) => chain.add("member", { tag: "MemberRegistered", payload: { name: input.title }, backlinks: {} }),
})

Command.make("Bad", {
	description: "Gives a requirement a parameter of the wrong tag.",
	offline: true,
	input: { member: Id.existing("MemberRegistered") },
	// @ts-expect-error -- a member's id where a book's is needed
	requires: (input) => [BookNotOnLoan.for({ book: input.member })],
	emits: [],
	handle: (_input, chain) => chain,
})

Command.make("Bad", {
	description: "Misspells an input field.",
	offline: true,
	input: { book: Id.existing("BookAdded") },
	// @ts-expect-error -- `bok` is not an input field
	requires: (input) => [BookNotOnLoan.for({ book: input.bok })],
	emits: [],
	handle: (_input, chain) => chain,
})

// A missing required field.
// @ts-expect-error -- `offline` is required
Command.make("Bad", { description: "", input: {}, emits: [], handle: (_input, chain) => chain })
// @ts-expect-error -- `description` is required
Command.make("Bad", { offline: true, input: {}, emits: [], handle: (_input, chain) => chain })
// @ts-expect-error -- `input` is required
Command.make("Bad", { description: "", offline: true, emits: [], handle: (_input, chain) => chain })
// @ts-expect-error -- `emits` is required
Command.make("Bad", { description: "", offline: true, input: {}, handle: (_input, chain) => chain })
// @ts-expect-error -- `handle` is required
Command.make("Bad", { description: "", offline: true, input: {}, emits: [] })

// AE12: `handle` gets the answers its requirements were checked against, by
// requirement name, typed by each query's answer.
const LoanIds = Query.make("LoanIds", {
	description: "The ids of a book's loans.",
	params: { book: Id("BookAdded") },
	sources: ({ book }) => Filter.tag("BookLoaned").tracesTo(book, { via: "book" }),
	fold: (f) => f.list((loan) => loan.id),
})

const BookOnLoan = Requirements.make("BookOnLoan", {
	over: LoanIds,
	holds: (loans) => loans.length > 0,
	otherwise: Requirement.refuse("BookNotOnLoan", "This book is not on loan."),
})

Command.make("ReturnBook", {
	description: "Returns a book's last loan.",
	offline: false,
	input: { book: Id.existing("BookAdded") },
	requires: (input) => [BookOnLoan.for({ book: input.book }), BookNotOnLoan.for({ book: input.book })],
	emits: ["BookReturned"],
	handle: (_input, chain, { answers }) => {
		const loans: ReadonlyArray<EventIdBrand<"BookLoaned">> = answers.BookOnLoan
		const open: number = answers.BookNotOnLoan
		// @ts-expect-error -- a count is not a list
		const notAList: ReadonlyArray<unknown> = answers.BookNotOnLoan
		// @ts-expect-error -- no requirement of that name is listed
		void answers.BookMissing
		void open
		void notAList
		return chain.add("return", { tag: "BookReturned", payload: {}, backlinks: { loan: loans.at(-1)! } })
	},
})

// A command without requirements has no answers.
Command.make("NoAnswers", {
	description: "Adds nothing.",
	offline: true,
	input: {},
	emits: [],
	handle: (_input, chain, { answers }) => {
		// @ts-expect-error -- nothing is required, so nothing is answered
		void answers.BookOnLoan
		return chain
	},
})

// A requirement listed twice does not compile: `answers` would be ambiguous.
Command.make("Twice", {
	description: "Lists one requirement twice.",
	offline: true,
	input: { book: Id.existing("BookAdded"), other: Id.existing("BookAdded") },
	// @ts-expect-error -- BookOnLoan is listed twice
	requires: (input) => [BookOnLoan.for({ book: input.book }), BookOnLoan.for({ book: input.other })],
	emits: [],
	handle: (_input, chain) => chain,
})

// The same for a record's requirements.
Command.record("BookReturned", {
	offline: false,
	// @ts-expect-error -- BookOnLoan is listed twice
	requires: () => [BookOnLoan.for({ book: "" as EventIdBrand<"BookAdded"> }), BookOnLoan.for({ book: "" as EventIdBrand<"BookAdded"> })],
})
