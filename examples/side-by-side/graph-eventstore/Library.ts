/**
 * The library-loans domain in graph-eventstore, for DOC02: the same domain as `../alchemy/Library.ts`, and the
 * library's own fixture (`graph-eventstore-testing`'s `libraryRegistry`), written as a reader would write it.
 *
 * There are no aggregates. Books and members are root events; a loan is a `BookLoaned` event that backlinks
 * its book and its member, so a loan of a book nobody added, or to someone who never registered, cannot be
 * written at all; a return backlinks its loan. Ids are content addresses: nobody picks a loan id. A rule is a
 * condition on a query's answer, checked by `Verify.model`.
 */
import { Effect, Schema as S } from "effect"
import { CommandRegistry, DraftEventChain, EventStore, Model, Registry, Rule } from "graph-eventstore"
import { Api } from "graph-eventstore-api"

// #region events
// ============================================================================
// Events: one literal grouped by domain; per tag, its payload, its backlinks, and what makes two recordings one fact
// ============================================================================

export const registry = Registry.define({
	Catalog: {
		BookAdded: {
			payload: { title: S.String, isbn: S.String },
			oneFactPer: ["isbn"],
		},
		MemberRegistered: {
			payload: { name: S.String },
			oneFactPer: ["name"],
		},
	},
	Lending: {
		BookLoaned: {
			payload: {},
			backlinks: { book: "BookAdded", member: "MemberRegistered" },
			oneFactPer: ["book", "member"],
		},
		BookReturned: {
			payload: {},
			backlinks: { loan: "BookLoaned" },
			oneFactPer: ["loan"],
		},
	},
})

// #endregion events

// #region commands
const { Command, Requirement, Query, Filter, Id, refuse } = Model.kit(registry)

// ============================================================================
// Queries: sources computed from parameters, and a fold over them
// ============================================================================

/** How many loans of a book are open: its loans less its returns. */
export const OpenLoans = Query.make("OpenLoans", {
	description: "How many loans of a book are open: its loans less its returns.",
	params: { book: Id("BookAdded") },
	sources: ({ book }) => Filter.tag(["BookLoaned", "BookReturned"]).tracesTo(book, { anyRole: "BookAdded" }),
	fold: (f) => f.reduce(0, (open, event) => (event.tag === "BookLoaned" ? open + 1 : open - 1)),
	bound: { events: 1_000 },
})

/** Whether a loan was returned. */
export const LoanStatus = Query.make("LoanStatus", {
	description: "Whether a loan was returned.",
	params: { loan: Id("BookLoaned") },
	sources: ({ loan }) => Filter.tag("BookReturned").tracesTo(loan, { via: "loan" }),
	fold: (f) => f.reduce<"Open" | "Returned">("Open", () => "Returned"),
	bound: { events: 10 },
})

// ============================================================================
// Requirements: a condition on a query's answer, checked where a command runs
// ============================================================================

const BookIsAvailable = Requirement.make("BookIsAvailable", {
	over: OpenLoans,
	holds: (open) => open === 0,
	otherwise: refuse("BookAlreadyLoaned", "This book is already on loan."),
})

const LoanIsOpen = Requirement.make("LoanIsOpen", {
	over: LoanStatus,
	holds: (status) => status === "Open",
	otherwise: refuse("LoanAlreadyReturned", "This loan was already returned."),
})

// ============================================================================
// Commands: one definition each. An input that names an event decodes only if the store holds it (`Id.existing`)
// ============================================================================

export const AddBook = Command.make("AddBook", {
	description: "Adds a book to the catalogue.",
	offline: true,
	input: { title: S.String, isbn: S.String },
	emits: ["BookAdded"],
	handle: (input, chain) => chain.add("book", { tag: "BookAdded", payload: input, backlinks: {} }),
})

export const RegisterMember = Command.make("RegisterMember", {
	description: "Registers a member.",
	offline: true,
	input: { name: S.String },
	emits: ["MemberRegistered"],
	handle: (input, chain) => chain.add("member", { tag: "MemberRegistered", payload: input, backlinks: {} }),
})

/** Online only: two devices deciding it offline could both lend the same book. */
export const LoanBook = Command.make("LoanBook", {
	description: "Loans a book to a member; refused if the book is on loan.",
	offline: false,
	input: { book: Id.existing("BookAdded"), member: Id.existing("MemberRegistered") },
	requires: (input) => [BookIsAvailable.for({ book: input.book })],
	emits: ["BookLoaned"],
	handle: (input, chain) =>
		chain.add("loan", { tag: "BookLoaned", payload: {}, backlinks: { book: input.book, member: input.member } }),
})

/** Offline: a return can be recorded on a disconnected device. */
export const ReturnBook = Command.make("ReturnBook", {
	description: "Returns a loan; refused if it was returned already.",
	offline: true,
	input: { loan: Id.existing("BookLoaned") },
	requires: (input) => [LoanIsOpen.for({ loan: input.loan })],
	emits: ["BookReturned"],
	handle: (input, chain) => chain.add("return", { tag: "BookReturned", payload: {}, backlinks: { loan: input.loan } }),
})

export const commands = new CommandRegistry(registry).add(AddBook).add(RegisterMember).add(LoanBook).add(ReturnBook)

// #endregion commands

// #region model
// ============================================================================
// Rules: conditions on queries, over every event of a tag
// ============================================================================

/** A book has at most one open loan, on every store; under merge it needs coordination (LoanBook is online). */
export const OneOpenLoanPerBook = Rule.always("OneOpenLoanPerBook", {
	over: OpenLoans,
	forEach: "BookAdded",
	holds: (open) => open <= 1,
	merge: "coordinated",
})

/** A returned loan stays returned, and still does after replicas merge. */
export const AReturnedLoanStaysReturned = Rule.stable("AReturnedLoanStaysReturned", {
	over: LoanStatus,
	forEach: "BookLoaned",
	holds: ({ before, after }) => before !== "Returned" || after === "Returned",
	merge: "required",
})

/** Some sequence of commands lends a book. */
export const ABookCanBeLoaned = Rule.sometimes("ABookCanBeLoaned", {
	over: OpenLoans,
	forEach: "BookAdded",
	holds: (open) => open === 1,
})

// ============================================================================
// The model and its Api
// ============================================================================

export const Library = Model.make("Library", {
	registry,
	commands,
	queries: [OpenLoans, LoanStatus],
	rules: [OneOpenLoanPerBook, AReturnedLoanStaysReturned, ABookCanBeLoaned],
})

export const LibraryApi = Api.make(Library, {
	expose: { commands: ["AddBook", "RegisterMember", "LoanBook", "ReturnBook"], queries: ["OpenLoans", "LoanStatus"] },
})

// #endregion model

// ============================================================================
// What every checked sequence starts from: one book and two members
// ============================================================================

export const setup = Effect.gen(function* () {
	const store = yield* EventStore
	yield* store.append(
		DraftEventChain.create(registry)
			.add("book", { tag: "BookAdded", payload: { title: "Seeing Like a State", isbn: "978-0300078152" }, backlinks: {} })
			.add("mary", { tag: "MemberRegistered", payload: { name: "Mary" }, backlinks: {} })
			.add("bob", { tag: "MemberRegistered", payload: { name: "Bob" }, backlinks: {} })
	)
})

/** The setup and a loan, so ReturnBook, whose input names a loan, is probed too. */
export const probeSetup = Effect.gen(function* () {
	const store = yield* EventStore
	yield* store.append(
		DraftEventChain.create(registry)
			.add("book", { tag: "BookAdded", payload: { title: "Seeing Like a State", isbn: "978-0300078152" }, backlinks: {} })
			.add("mary", { tag: "MemberRegistered", payload: { name: "Mary" }, backlinks: {} })
			.add("loan", (ctx) => ({ tag: "BookLoaned", payload: {}, backlinks: { book: ctx.refs.book, member: ctx.refs.mary } }))
	)
})
