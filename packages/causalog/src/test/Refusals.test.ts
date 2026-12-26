/**
 * A command's refusals (#496, CM-1, CM-4, D-2): a refusal is an error tagged
 * by the name given to `refuse`, a schema class a caller catches by that
 * name; several failed requirements give the first's tag, with the others
 * beside it; a requirement's functions take the answer, then the parameters.
 * Over the library example (`examples/library`).
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect, Schema } from "effect"

import { BookIsAvailable, LoanBook, OpenLoans } from "../../examples/library/commands-lending.js"
import { libraryRegistry } from "../../examples/library/registry.js"
import * as Actor from "../Actor.js"
import * as Commands from "../Commands.js"
import { DraftEventChain } from "../DraftEventChain.js"
import { EventStore } from "../EventStore.js"
import { Memory } from "../memory.js"
import * as Model from "../Model.js"
import * as Requirement from "../Requirement.js"

const { Command, Filter, Id, Requirement: Requirements, refuse } = Model.kit(libraryRegistry)

/** `LoanBook`'s input: a book and a member the store holds. */
const loanInput = { book: Id.existing("BookAdded"), member: Id.existing("MemberRegistered") }

/** Two books and a member. */
const seed = Effect.gen(function* () {
	const store = yield* EventStore.for(libraryRegistry)
	const { ids } = yield* store.append(
		DraftEventChain.create(libraryRegistry)
			.add("book", { tag: "BookAdded", payload: { title: "Seeing Like a State", isbn: "978-0300078152" }, backlinks: {} })
			.add("other", { tag: "BookAdded", payload: { title: "Metis", isbn: "978-0000000002" }, backlinks: {} })
			.add("member", { tag: "MemberRegistered", payload: { name: "Mary" }, backlinks: {} })
	)
	return ids
})

/** How many loans the store holds. */
const loans = Effect.flatMap(EventStore.for(libraryRegistry), (store) => store.count(Filter.tag("BookLoaned")))

/** Two requirements over one book, declared in this order, each refusing with its own name. */
const FirstHolds = Requirements.make("FirstHolds", {
	over: OpenLoans,
	holds: (open) => open.length === 0,
	otherwise: refuse("FirstRefused", "The first requirement refused."),
})
const SecondHolds = Requirements.make("SecondHolds", {
	over: OpenLoans,
	holds: () => false,
	otherwise: refuse("SecondRefused", "The second requirement refused."),
})
const LoanTwice = Command.make("LoanTwice", {
	description: "Loans a book under two requirements.",
	offline: false,
	input: loanInput,
	requires: (input) => [FirstHolds.for({ book: input.book }), SecondHolds.for({ book: input.book })],
	emits: ["BookLoaned"],
	handle: (input, chain) =>
		chain.add("loan", { tag: "BookLoaned", payload: {}, backlinks: { book: input.book, member: input.member } }),
})

const run = <A, E>(effect: Effect.Effect<A, E, EventStore | Actor.Identifier>) =>
	effect.pipe(Actor.provide(Actor.test()), Effect.provide(Memory.layer(libraryRegistry)))

describe("A command's refusals (#496)", () => {
	it.effect.fails("#496: a refusal is an error tagged by the name given to refuse", () =>
		run(
			Effect.gen(function* () {
				const { book, member } = yield* seed
				yield* Commands.run(LoanBook, { book, member })
				const before = yield* loans

				const refused = yield* Effect.flip(Commands.run(LoanBook, { book, member }))
				expect(refused).toMatchObject({
					_tag: "BookAlreadyLoaned",
					requirement: BookIsAvailable.name,
					message: "This book is already on loan.",
				})
				expect(BookIsAvailable.name).toBe("BookIsAvailable")
				// A schema class: it encodes and decodes, so it travels as it is.
				expect(Schema.isSchema(refused.constructor)).toBe(true)
				// Nothing was appended by the refused run.
				expect(yield* loans).toBe(before)

				const again = Commands.run(LoanBook, { book, member })
				// @ts-expect-error #496: not built yet
				const recovered: Effect.Effect<unknown, unknown, Effect.Services<typeof again>> = Effect.catchTag(again, "BookAlreadyLoaned", (error) => Effect.succeed(error.requirement))
				expect(yield* recovered).toBe("BookIsAvailable")

				const root = yield* Effect.promise(() => import("../index.js"))
				expect(Object.keys(root)).not.toContain("RequirementFailed")
			})
		)
	)

	it.effect.fails("#496: two requirements that fail give the first's tag, the others beside it", () =>
		run(
			Effect.gen(function* () {
				const { book, other, member } = yield* seed
				yield* Commands.run(LoanBook, { book, member })

				// Both fail (the book is on loan): the first's tag, the second beside it.
				const both = yield* Effect.flip(Commands.run(LoanTwice, { book, member }))
				expect(both).toMatchObject({
					_tag: "FirstRefused",
					requirement: "FirstHolds",
					message: "The first requirement refused.",
					others: [{ _tag: "SecondRefused", requirement: "SecondHolds", message: "The second requirement refused." }],
				})

				// Only the second fails (the other book is on the shelf): its tag, nothing beside it.
				const second = yield* Effect.flip(Commands.run(LoanTwice, { book: other, member }))
				expect(second).toMatchObject({
					_tag: "SecondRefused",
					requirement: "SecondHolds",
					message: "The second requirement refused.",
					others: [],
				})
			})
		)
	)

	it.effect.fails("#496: a requirement's functions take the answer, then the parameters", () =>
		run(
			Effect.gen(function* () {
				const { book, member } = yield* seed
				yield* Commands.run(LoanBook, { book, member })

				// `detail` answers a message built from the answer (the open loans) and the parameters (the book).
				// @ts-expect-error #496: not built yet
				const Explained = Requirements.make("Explained", { over: OpenLoans, holds: (open, params) => open.length === 0 && params.book !== undefined, detail: (open, params) => `${open.length} open loan(s) of ${params.book}`, otherwise: refuse("BookAlreadyLoaned", "This book is already on loan."), or: [refuse("BookReserved", "This book is reserved.")] })
				// `detail` answers a Refused naming one of `or`'s refusals.
				// @ts-expect-error #496: not built yet
				const Reserved = Requirements.make("Reserved", { over: OpenLoans, holds: (open) => open.length === 0, detail: () => new Requirement.Refused({ name: "BookReserved" }), otherwise: refuse("BookAlreadyLoaned", "This book is already on loan."), or: [refuse("BookReserved", "This book is reserved.")] })

				// `make`'s options (its `condition` parameter) name no `fails` and no `alsoRefusesWith`: `detail` and `or` replace them.
				type OldOptions = Extract<keyof Parameters<typeof Requirements.make>[1], "fails" | "alsoRefusesWith">
				// @ts-expect-error #496: not built yet
				const noOldOptions: [OldOptions] extends [never] ? true : false = true
				expect(noOldOptions).toBe(true)

				const LoanExplained = Command.make("LoanExplained", {
					description: "Loans a book under Explained.",
					offline: false,
					input: loanInput,
					requires: (input) => [Explained.for({ book: input.book })],
					emits: ["BookLoaned"],
					handle: (input, chain) =>
						chain.add("loan", { tag: "BookLoaned", payload: {}, backlinks: { book: input.book, member: input.member } }),
				})
				const LoanReserved = Command.make("LoanReserved", {
					description: "Loans a book under Reserved.",
					offline: false,
					input: loanInput,
					requires: (input) => [Reserved.for({ book: input.book })],
					emits: ["BookLoaned"],
					handle: (input, chain) =>
						chain.add("loan", { tag: "BookLoaned", payload: {}, backlinks: { book: input.book, member: input.member } }),
				})

				const explained = yield* Effect.flip(Commands.run(LoanExplained, { book, member }))
				expect(explained).toMatchObject({ _tag: "BookAlreadyLoaned", requirement: "Explained", message: `1 open loan(s) of ${book}` })

				const reserved = yield* Effect.flip(Commands.run(LoanReserved, { book, member }))
				expect(reserved).toMatchObject({ _tag: "BookReserved", requirement: "Reserved" })
			})
		)
	)

	it.effect("#496: a command whose requirements hold appends once", () =>
		run(
			Effect.gen(function* () {
				const { book, other, member } = yield* seed
				const before = yield* loans

				const loaned = yield* Commands.run(LoanBook, { book, member })
				expect(loaned.appended).toHaveLength(1)
				expect(yield* loans).toBe(before + 1)

				// Another book: its requirement holds too.
				yield* Commands.run(LoanBook, { book: other, member })
				expect(yield* loans).toBe(before + 2)
			})
		)
	)
})
