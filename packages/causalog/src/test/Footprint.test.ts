// P03: footprints from a model's commands, on the library fixture. The
// shapes are listed (snapshot) and stable across runs; a command that pins a
// tag removes it from the free list; the recorder sees what a real run pins.
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Layer, Schema as S } from "effect"

import * as Footprint from "../Footprint.js"
import * as Model from "../Model.js"
import * as Requirement from "../Requirement.js"
import { EventStore } from "../EventStore.js"
import { Memory } from "../memory.js"
import * as Queries from "../Queries.js"
import { makeLineageEventFilter } from "../LineageEventFilter.js"
import { libraryRegistry, seedLibrary } from "./libraryFixture.js"

import type { EventIdBrand } from "../GraphNode.js"

const registry = libraryRegistry

const { Command, Query, Filter, Id } = Model.kit(registry)

const BooksWithIsbn = Query.make("BooksWithIsbn", {
	description: "How many books have this ISBN.",
	params: { isbn: S.String },
	sources: ({ isbn }) => makeLineageEventFilter(registry, "BookAdded", { payload: { "==": [{ var: "isbn" }, isbn] } }),
	fold: (f) => f.reduce(0, (count) => count + 1),
})

const BookLoans = Query.make("BookLoans", {
	description: "How many times a book was loaned.",
	params: { book: S.String },
	sources: ({ book }) =>
		makeLineageEventFilter(registry, "BookLoaned", { lineage: { BookAdded: [book as EventIdBrand<"BookAdded">] } }),
	fold: (f) => f.reduce(0, (count) => count + 1),
})

const LoanReturns = Query.make("LoanReturns", {
	description: "How many times a loan was returned.",
	params: { loan: S.String },
	sources: ({ loan }) =>
		makeLineageEventFilter(registry, "BookReturned", { lineage: { BookLoaned: [loan as EventIdBrand<"BookLoaned">] } }),
	fold: (f) => f.reduce(0, (count) => count + 1),
})

const IsbnIsNew = Requirement.make(registry, "ISBN is new", {
	over: BooksWithIsbn,
	holds: (books) => books === 0,
	otherwise: Requirement.refuse("IsbnTaken", "A book with this ISBN is already in the catalogue."),
	description: "No book with this ISBN was added.",
})

const BookIsAvailable = Requirement.make(registry, "Book is available", {
	over: BookLoans,
	holds: (loans) => loans === 0,
	otherwise: Requirement.refuse("BookAlreadyLoaned", "This book is already on loan."),
	description: "The book has no loan.",
})

const LoanIsOpen = Requirement.make(registry, "Loan is open", {
	over: LoanReturns,
	holds: (returns) => returns === 0,
	otherwise: Requirement.refuse("LoanAlreadyReturned", "This loan was already returned."),
	description: "The loan has not been returned.",
})

const addBook = Command.make("AddBook", {
	description: "Adds a book; refused if its ISBN is taken.",
	offline: false,
	input: { title: S.String, isbn: S.String },
	requires: (input) => [IsbnIsNew.for({ isbn: input.isbn })],
	emits: ["BookAdded"],
	handle: (input, chain) => chain.add("book", { tag: "BookAdded", payload: input, backlinks: {} }),
})

const registerMember = Command.make("RegisterMember", {
	description: "Registers a member.",
	offline: true,
	input: { name: S.String },
	emits: ["MemberRegistered"],
	handle: (input, chain) => chain.add("member", { tag: "MemberRegistered", payload: input, backlinks: {} }),
})

const loanBook = Command.make("LoanBook", {
	description: "Loans a book to a member; refused if it is on loan.",
	offline: false,
	input: { book: S.String, member: S.String },
	requires: (input) => [BookIsAvailable.for({ book: input.book })],
	// Read, not pinned: the member's other loans do not decide this one.
	reads: (input) => ({
		memberLoans: makeLineageEventFilter(registry, "BookLoaned", {
			lineage: { MemberRegistered: [input.member as EventIdBrand<"MemberRegistered">] },
		}),
	}),
	unpinned: { memberLoans: { reason: "shown to the librarian only" } },
	emits: ["BookLoaned"],
	handle: (input, chain) =>
		chain.add("loan", {
			tag: "BookLoaned",
			payload: {},
			backlinks: { book: input.book as never, member: input.member as never },
		}),
})

const returnBook = Command.make("ReturnBook", {
	description: "Returns a loan; refused if it was returned already.",
	offline: false,
	input: { loan: S.String },
	requires: (input) => [LoanIsOpen.for({ loan: input.loan })],
	// The loan by its own id.
	reads: (input) => ({
		loan: makeLineageEventFilter(registry, "BookLoaned", { ids: [input.loan as EventIdBrand<"BookLoaned">] }),
	}),
	emits: ["BookReturned"],
	handle: (input, chain) =>
		chain.add("return", { tag: "BookReturned", payload: {}, backlinks: { loan: input.loan as never } }),
})

const commands = [addBook, registerMember, loanBook, returnBook] as const
const library = Model.make("Library", { events: registry, commands, queries: [] })

describe("Footprint (P03)", () => {
	it.effect("lists the library fixture's footprints and watch shapes", () =>
		Effect.gen(function* () {
			expect(yield* Footprint.report(library)).toMatchInlineSnapshot(`
				"AddBook
				  pins     (BookAdded, ⊤)
				  reads    BookAdded
				  emits    BookAdded → registers under (BookAdded, ⊤)
				  probes   32/32 reached captureContext
				RegisterMember
				  pins     —
				  reads    —
				  emits    MemberRegistered (free)
				  probes   none: it reads nothing
				LoanBook
				  pins     (BookLoaned, BookAdded)
				  reads    BookLoaned
				  emits    BookLoaned → registers under (BookLoaned, BookAdded) (BookLoaned, self)
				  probes   32/32 reached captureContext
				ReturnBook
				  pins     (BookLoaned, self) (BookReturned, BookLoaned)
				  reads    BookLoaned BookReturned
				  emits    BookReturned → registers under (BookReturned, BookLoaned)
				  probes   32/32 reached captureContext

				watch shapes  (BookAdded, ⊤) (BookLoaned, BookAdded) (BookLoaned, self) (BookReturned, BookLoaned)
				free tags     MemberRegistered"
			`)
		})
	)

	it.effect("is stable across runs", () =>
		Effect.gen(function* () {
			const first = yield* Footprint.all(library)
			const second = yield* Footprint.all(library)
			expect(second).toEqual(first)
		})
	)

	it.effect("leaves an advisory read out of the pins but not out of the reads", () =>
		Effect.gen(function* () {
			const footprint = yield* Footprint.of(loanBook, registry)
			expect(footprint.pins.map(Footprint.formatShape)).toEqual(["(BookLoaned, BookAdded)"])
			expect(footprint.reads).toEqual(["BookLoaned"])
		})
	)

	it.effect("a command pinning a tag removes it from the free list", () =>
		Effect.gen(function* () {
			expect(yield* Footprint.freeTags(library)).toEqual(["MemberRegistered"])

			const MembersNamed = Query.make("MembersNamed", {
				description: "How many members have this name.",
				params: { name: S.String },
				sources: ({ name }) =>
					makeLineageEventFilter(registry, "MemberRegistered", { payload: { "==": [{ var: "name" }, name] } }),
				fold: (f) => f.reduce(0, (count) => count + 1),
			})
			const NameIsNew = Requirement.make(registry, "Name is new", {
				over: MembersNamed,
				holds: (members) => members === 0,
				otherwise: Requirement.refuse("NameTaken", "A member with this name is already registered."),
				description: "No member with this name is registered.",
			})
			const registerUniqueMember = Command.make("RegisterUniqueMember", {
				description: "Registers a member; refused if the name is taken.",
				offline: false,
				input: { name: S.String },
				requires: (input) => [NameIsNew.for({ name: input.name })],
				emits: ["MemberRegistered"],
				handle: (input, chain) => chain.add("member", { tag: "MemberRegistered", payload: input, backlinks: {} }),
			})

			const withIt = Model.make("Library", { events: registry, commands: [...commands, registerUniqueMember], queries: [] })
			expect(yield* Footprint.freeTags(withIt)).toEqual([])
			expect((yield* Footprint.shapes(withIt)).map(Footprint.formatShape)).toContain(
				"(MemberRegistered, ⊤)"
			)
		})
	)

	it.effect("the recorder logs the shapes a real run pins, and the run goes on", () => {
		const recorder = Footprint.recorder()
		return Effect.gen(function* () {
			const { book, member } = yield* seedLibrary
			const store = yield* EventStore
			// The seeded book is on loan already, so the requirement refuses it:
			// the context was still captured, through the recorder.
			const outcome = yield* loanBook.execute({ book, member }).pipe(Effect.provideService(EventStore, store))
			expect(outcome._tag).toBe("Failure")
			expect(recorder.shapes().map(Footprint.formatShape)).toEqual(["(BookLoaned, BookAdded)"])
			expect(recorder.reads()).toEqual(["BookLoaned"])
		}).pipe(Effect.provide(recorder.layer.pipe(Layer.provide(Memory.layer(registry)))))
	})
})

// QL05: sources as templates. Each query is written twice, as a function of
// its parameters; the second's template is detected from its sources, and
// answers with the first's filter.
describe("Footprint of a template (QL05)", () => {
	const params = { book: Id("BookAdded"), loan: Id("BookLoaned") }
	const LoanStateFn = Query.make("LoanStateFn", {
		description: "A book's loans, and whether one loan was returned.",
		params,
		sources: ({ book, loan }) =>
			Filter.or(
				Filter.tag("BookLoaned").tracesTo(book, { via: "book" }),
				Filter.tag("BookReturned").tracesTo(loan, { via: "loan" }),
				Filter.tag("BookLoaned").only(loan)
			),
		fold: (f) => f.count(),
	})
	const LoanState = Query.make("LoanState", {
		description: "A book's loans, and whether one loan was returned.",
		params,
		sources: (p) =>
			Filter.or(
				Filter.tag("BookLoaned").tracesTo(p.book, { via: "book" }),
				Filter.tag("BookReturned").tracesTo(p.loan, { via: "loan" }),
				Filter.tag("BookLoaned").only(p.loan)
			),
		fold: (f) => f.count(),
	})
	const OnLoanFn = Query.make("OnLoanFn", {
		description: "Whether a book was ever loaned, by any role.",
		params: { book: Id("BookAdded") },
		sources: ({ book }) => Filter.tag("BookLoaned", "BookReturned").tracesTo(book, { anyRole: "BookAdded" }),
		fold: (f) => f.exists(),
	})
	const OnLoan = Query.make("OnLoan", {
		description: "Whether a book was ever loaned, by any role.",
		params: { book: Id("BookAdded") },
		sources: (p) => Filter.tag("BookLoaned", "BookReturned").tracesTo(p.book, { anyRole: "BookAdded" }),
		fold: (f) => f.exists(),
	})

	it("a template answers with the function form's filter", () => {
		const book = "0190e0b5-0000-7000-8000-000000000001" as EventIdBrand<"BookAdded">
		const loan = "0190e0b5-0000-7000-8000-000000000002" as EventIdBrand<"BookLoaned">
		expect(LoanState.sources({ book, loan })).toEqual(LoanStateFn.sources({ book, loan }))
		expect(OnLoan.sources({ book })).toEqual(OnLoanFn.sources({ book }))
	})

	it.effect("sources that pass a parameter to anything but an id have no template, and run under the shadow read", () =>
		Effect.gen(function* () {
			// A window's bound takes the parameter as it is: no template could fill it in, so the query is probed.
			const Since = Query.make("LoansSince", {
				description: "A book's loans, since a time when one is given.",
				params: { book: Id("BookAdded"), since: S.optional(S.DateTimeUtc) },
				sources: ({ book, since }) =>
					Filter.tag("BookLoaned")
						.tracesTo(book, { via: "book" })
						.within(since === undefined ? {} : { from: since }),
				fold: (f) => f.count(),
			})
			expect(Since.template).toBeUndefined()
			expect(yield* Footprint.of(Since)).toMatchObject({ from: "probes", probes: 8 })
			// So is a parameter in a payload value the predicate does not read.
			const Where = Query.make("LoansWhere", {
				description: "A book's loans, behind a predicate over a parameter.",
				params: { book: Id("BookAdded") },
				sources: ({ book }) =>
					Filter.tag("BookLoaned").tracesTo(book, { via: "book" }).wherePredicate({ in: [{ var: "x" }, [book]] } as never),
				fold: (f) => f.count(),
			})
			expect(Where.template).toBeUndefined()
			// So is a struct parameter spread into a window: its fields cannot be listed.
			const Spread = Query.make("LoansInWindow", {
				description: "A book's loans in a window.",
				params: { book: Id("BookAdded"), window: S.Struct({ from: S.optional(S.DateTimeUtc) }) },
				sources: ({ book, window }) =>
					Filter.tag("BookLoaned")
						.tracesTo(book, { via: "book" })
						.within({ ...window }),
				fold: (f) => f.count(),
			})
			expect(Spread.template).toBeUndefined()

			const { book } = yield* seedLibrary
			const shadow = Effect.provide(Queries.shadow())
			expect((yield* Queries.run(Since, { book }).pipe(shadow)).value).toBe(1)
			const later = DateTime.makeUnsafe("2999-01-01T00:00:00Z")
			expect((yield* Queries.run(Since, { book, since: later }).pipe(shadow)).value).toBe(0)
			expect((yield* Queries.run(Spread, { book, window: {} }).pipe(shadow)).value).toBe(1)
			expect((yield* Queries.run(Spread, { book, window: { from: later } }).pipe(shadow)).value).toBe(0)
		}).pipe(Effect.provide(Memory.layer(registry)))
	)
})
