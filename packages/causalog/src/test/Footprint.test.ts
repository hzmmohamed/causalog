// P03: footprints from a model's commands, on the library fixture. The
// shapes are listed (snapshot) and stable across runs; a command that pins a
// tag removes it from the free list; the recorder sees what a real run pins.
import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer, Schema as S, Stream } from "effect"

import * as Footprint from "../Footprint.js"
import * as Model from "../Model.js"
import * as Requirement from "../Requirement.js"
import { EventStore } from "../EventStore.js"
import { Memory } from "../memory.js"
import { makeLineageEventFilter } from "../LineageEventFilter.js"
import { libraryRegistry, seedLibrary } from "./libraryFixture.js"

import type { EventIdBrand } from "../GraphNode.js"

const registry = libraryRegistry

const isEmpty = <A>(stream: Stream.Stream<A>) =>
	Effect.map(Stream.runCollect(stream), (rows) => rows.length === 0)

const IsbnIsNew = Requirement.make(registry, "ISBN is new", {
	otherwise: Requirement.refuse("IsbnTaken", "A book with this ISBN is already in the catalogue."),
	description: "No book with this ISBN was added.",
})
	.input(S.Struct({ isbn: S.String }))
	.filters(({ isbn }) => ({
		books: makeLineageEventFilter(registry, "BookAdded", { payload: { "==": [{ var: "isbn" }, isbn] } }),
	}))
	.validate((_input, context) => isEmpty(context.books))

const BookIsAvailable = Requirement.make(registry, "Book is available", {
	otherwise: Requirement.refuse("BookAlreadyLoaned", "This book is already on loan."),
	description: "The book has no loan.",
})
	.input(S.Struct({ book: S.String }))
	.filters(({ book }) => ({
		loans: makeLineageEventFilter(registry, "BookLoaned", {
			lineage: { BookAdded: [book as EventIdBrand<"BookAdded">] },
		}),
	}))
	.validate((_input, context) => isEmpty(context.loans))

const LoanIsOpen = Requirement.make(registry, "Loan is open", {
	otherwise: Requirement.refuse("LoanAlreadyReturned", "This loan was already returned."),
	description: "The loan has not been returned.",
})
	.input(S.Struct({ loan: S.String }))
	.filters(({ loan }) => ({
		returns: makeLineageEventFilter(registry, "BookReturned", {
			lineage: { BookLoaned: [loan as EventIdBrand<"BookLoaned">] },
		}),
	}))
	.validate((_input, context) => isEmpty(context.returns))

const { Command } = Model.kit(registry)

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
	advisory: { memberLoans: { reason: "shown to the librarian only" } },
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
				  probes   0/32 reached captureContext
				    missed: ran to completion without a context read — probing can miss a branch; the recorder is the backstop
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

			const NameIsNew = Requirement.make(registry, "Name is new", {
				otherwise: Requirement.refuse("NameTaken", "A member with this name is already registered."),
				description: "No member with this name is registered.",
			})
				.input(S.Struct({ name: S.String }))
				.filters(({ name }) => ({
					members: makeLineageEventFilter(registry, "MemberRegistered", {
						payload: { "==": [{ var: "name" }, name] },
					}),
				}))
				.validate((_input, context) => isEmpty(context.members))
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
