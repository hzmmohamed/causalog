/**
 * Requirements are queries (Q04, `docs/architecture/queries.md` §5): a
 * requirement made from a query and a condition on its answer. Its pinned read
 * is the query's sources, a command answers it from the context it captured,
 * and the same query runs on its own with `Queries.run`.
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect, Schema as S } from "effect"
import { TestClock } from "effect/testing"

import { DraftEventChain } from "../DraftEventChain.js"
import { EventStore, EventStoreReader } from "../EventStore.js"
import { Memory } from "../memory.js"
import * as Model from "../Model.js"
import * as Queries from "../Queries.js"
import * as Requirement from "../Requirement.js"
import { BOOK, libraryRegistry, MARY } from "./libraryFixture.js"

import type { EventIdBrand } from "../GraphNode.js"

const { Query, Filter, Id, Command, Requirement: Requirements } = Model.kit(libraryRegistry)

type BookId = EventIdBrand<"BookAdded">
type LoanId = EventIdBrand<"BookLoaned">

/** A book's loans that have not been returned. */
const OpenLoans = Query.make("OpenLoans", {
	description: "A book's loans that have not been returned.",
	params: { book: Id("BookAdded") },
	sources: ({ book }) => Filter.tag(["BookLoaned", "BookReturned"]).tracesTo(book, { anyRole: "BookAdded" }),
	fold: (f) =>
		f.reduce<ReadonlyArray<LoanId>>([], (open, event) =>
			event.tag === "BookLoaned"
				? [...open, event.id]
				: open.filter((loan) => loan !== event.parents.loan)
		),
})

/** One open loan per book: a predicate over `OpenLoans`. */
const BookNotOnLoan = Requirements.make("BookNotOnLoan", {
	over: OpenLoans,
	holds: (loans) => loans.length === 0,
	otherwise: Requirement.refuse("BookAlreadyLoaned", "This book is already on loan."),
	description: "A book has at most one open loan.",
	fails: (_params, loans) => new Requirement.Refused({ subjectId: loans[0]! }),
})

const LoanBook = Command.make("LoanBook", {
	description: "Loans a book to a member; refused if it is on loan.",
	offline: false,
	input: { book: Id("BookAdded"), member: Id("MemberRegistered") },
	requires: ({ book }) => [BookNotOnLoan.for({ book })],
	emits: ["BookLoaned"],
	handle: (input, chain) =>
		chain.add("loan", { tag: "BookLoaned", payload: {}, backlinks: { book: input.book, member: input.member } }),
})

const ReturnBook = Command.make("ReturnBook", {
	description: "Returns a loan.",
	offline: true,
	input: { loan: Id("BookLoaned") },
	emits: ["BookReturned"],
	handle: (input, chain) => chain.add("return", { tag: "BookReturned", payload: {}, backlinks: { loan: input.loan } }),
})

const { commands } = Model.make("Library", { events: libraryRegistry, commands: [LoanBook, ReturnBook], queries: [] })

/** A book and two members. */
const seed = Effect.gen(function* () {
	const store = yield* EventStore
	const { ids } = yield* store.append(
		DraftEventChain.create(libraryRegistry)
			.add("book", { tag: "BookAdded", payload: BOOK, backlinks: {} })
			.add("mary", { tag: "MemberRegistered", payload: MARY, backlinks: {} })
			.add("tom", { tag: "MemberRegistered", payload: { name: "Tom" }, backlinks: {} })
	)
	return ids
})

const loan = (book: BookId, member: EventIdBrand<"MemberRegistered">) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		return yield* commands.LoanBook.execute({ book, member }).pipe(Effect.provideService(EventStore, store))
	})

describe("Requirements are queries (Q04)", () => {
	it("its input is the query's parameters and its read is the query's sources", () =>
		Effect.gen(function* () {
			expect(BookNotOnLoan.over).toBe(OpenLoans)
			expect(BookNotOnLoan.inputSchema).toBe(OpenLoans.params)
			const book = "01890000-0000-7000-8000-000000000000" as BookId
			const rule = yield* BookNotOnLoan.definition({ book }, undefined as never)
			expect(Object.keys(rule.filters)).toEqual(["OpenLoans"])
			expect(rule.filters.OpenLoans).toEqual(OpenLoans.sources({ book }))
		}).pipe(Effect.runSync))

	it.effect("refuses a second loan of a book; the same query run alone returns the open loan", () =>
		Effect.gen(function* () {
			const { book, mary, tom } = yield* seed
			const first = yield* loan(book, mary)
			expect(first._tag).toBe("Success")
			const marysLoan = first._tag === "Success" ? first.success.ids.loan : undefined

			const second = yield* loan(book, tom)
			expect(second._tag).toBe("Failure")
			expect(second._tag === "Failure" ? second.failure : undefined).toMatchObject({
				_tag: "RequirementFailed",
				errorTypeName: "BookAlreadyLoaned",
				subjectId: marysLoan,
				violations: [{ requirementName: "BookNotOnLoan", errorTypeName: "BookAlreadyLoaned" }],
			})

			const open = yield* Queries.run(OpenLoans, { book })
			expect(open.value).toEqual([marysLoan])
		}).pipe(Effect.provide(Memory.layer(libraryRegistry)))
	)

	it.effect("holds again once the loan is returned: the condition is on the fold, not the rows", () =>
		Effect.gen(function* () {
			const { book, mary, tom } = yield* seed
			const first = yield* loan(book, mary)
			const marysLoan = first._tag === "Success" ? first.success.ids.loan! : ("" as LoanId)
			// `OpenLoans` folds in `(occurredAt, id)` order: the return comes after the loan.
			yield* TestClock.adjust("1 second")
			const store = yield* EventStore
			const returned = yield* commands.ReturnBook.execute({ loan: marysLoan }).pipe(
				Effect.provideService(EventStore, store)
			)
			expect(returned._tag).toBe("Success")
			yield* TestClock.adjust("1 second")
			const again = yield* loan(book, tom)
			expect(again._tag === "Failure" ? again.failure : again._tag).toBe("Success")
			expect((yield* Queries.run(OpenLoans, { book })).value).toHaveLength(1)
		}).pipe(Effect.provide(Memory.layer(libraryRegistry)))
	)

	it.effect("answers the requirement from the captured context, not the live store", () =>
		Effect.gen(function* () {
			const { book, mary, tom } = yield* seed
			yield* loan(book, mary)
			const store = yield* EventStore
			// A store whose live reads die: the command reads only its context.
			const contextOnly = {
				...store,
				query: () => Effect.die(new Error("a requirement read the live store")),
			} as typeof store
			const second = yield* commands.LoanBook.execute({ book, member: tom }).pipe(
				Effect.provideService(EventStore, contextOnly),
				Effect.provideService(EventStoreReader, contextOnly)
			)
			expect(second._tag === "Failure" ? second.failure : undefined).toMatchObject({
				_tag: "RequirementFailed",
				errorTypeName: "BookAlreadyLoaned",
			})
		}).pipe(Effect.provide(Memory.layer(libraryRegistry)))
	)

	it.effect("a payload-only requirement is still the builder form", () =>
		Effect.gen(function* () {
			const NonEmptyTitle = Requirements.make("NonEmptyTitle", {
				otherwise: Requirement.refuse("TitleMissing", "A book needs a title."),
				description: "A book has a title.",
			})
				.input(S.Struct({ title: S.String }))
				.validate(({ title }) => Effect.succeed(title.length > 0))
			expect(NonEmptyTitle.over).toBeUndefined()
			const rule = yield* NonEmptyTitle.definition({ title: "" }, undefined as never)
			expect(rule.filters).toEqual({})
		})
	)
})

describe("#369: the requirement builder is removed (CM-5)", () => {
	/** Calls `make`, expecting a throw; returns what it returned, if anything. */
	const madeWithoutOver = (make: () => unknown): unknown => {
		let made: unknown
		expect(() => {
			made = make()
		}).toThrow(/over/)
		return made
	}
	const hasInput = (made: unknown): boolean =>
		typeof made === "object" && made !== null && typeof (made as { input?: unknown }).input === "function"

	it.fails("#369: a requirement is made over a query, or not at all", () => {
		// Control: a requirement made over a query is still a definition over it.
		expect(BookNotOnLoan.over).toBe(OpenLoans)
		expect(typeof BookNotOnLoan.definition).toBe("function")

		// The kit's `make` without `over`: the cast hides the overload that is gone.
		const fromKit = madeWithoutOver(() =>
			Requirements.make(
				"NonEmptyTitle",
				{
					otherwise: Requirement.refuse("TitleMissing", "A book needs a title."),
					description: "A book has a title.",
				} as never
			)
		)
		expect(hasInput(fromKit)).toBe(false)

		// The root's `Requirement.make(registry, …)` without `over`.
		const fromRoot = madeWithoutOver(() =>
			Requirement.make(libraryRegistry, "Closed", {
				otherwise: Requirement.refuse("ClosedRefused", "Closed refused."),
			} as never)
		)
		expect(hasInput(fromRoot)).toBe(false)
	})

	it.fails("#369: the requirement module holds no builder", () => {
		const keys = Object.keys(Requirement)
		// Controls: the module still makes requirements and refusals.
		expect(keys).toContain("make")
		expect(keys).toContain("refuse")
		expect(keys).not.toContain("Builder")
		expect(keys.filter((key) => key.startsWith("Builder"))).toEqual([])
	})
})
