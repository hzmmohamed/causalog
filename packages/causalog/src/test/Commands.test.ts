/**
 * `Commands.run(command, input)` (AE08): succeeds with what the command
 * appended (`ids` by the chain's names, `all` in chain order, `appended` what
 * this call stored) and fails with its refusal, typed.
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect, Schema as S } from "effect"

import * as Actor from "../Actor.js"
import * as Commands from "../Commands.js"
import type { CommandDomainError, CommandInfrastructureError, RequirementFailed } from "../CommandBuilder.js"
import { DraftEventChain } from "../DraftEventChain.js"
import { EventStore } from "../EventStore.js"
import type { EventIdBrand } from "../GraphNode.js"
import { Memory } from "../memory.js"
import * as Model from "../Model.js"
import * as Requirement from "../Requirement.js"
import { BOOK, libraryRegistry, MARY } from "./libraryFixture.js"

const { Command, Query, Filter, Id, Requirement: Requirements } = Model.kit(libraryRegistry)

const Loans = Query.make("Loans", {
	description: "A book's loans.",
	params: { book: Id("BookAdded") },
	sources: ({ book }) => Filter.tag("BookLoaned").tracesTo(book, { via: "book" }),
	fold: (f) => f.count(),
})

const NotOnLoan = Requirements.make("NotOnLoan", {
	over: Loans,
	holds: (loans) => loans === 0,
	otherwise: Requirement.refuse("BookOnLoan", "The book is on loan."),
})

const LoanBook = Command.make("LoanBook", {
	description: "Loans a book to a member; refused if it is on loan.",
	offline: false,
	input: { book: Id.existing("BookAdded"), member: Id.existing("MemberRegistered") },
	requires: (input) => [NotOnLoan.for({ book: input.book })],
	emits: ["BookLoaned"],
	handle: (input, chain) =>
		chain.add("loan", { tag: "BookLoaned", payload: {}, backlinks: { book: input.book, member: input.member } }),
})

const AddBook = Command.make("AddBook", {
	description: "Adds a book, with the member who brought it.",
	offline: true,
	input: { title: S.String, member: S.String },
	emits: ["BookAdded", "MemberRegistered"],
	handle: (input, chain) =>
		chain
			.add("book", { tag: "BookAdded", payload: { ...BOOK, title: input.title }, backlinks: {} })
			.add("member", { tag: "MemberRegistered", payload: { ...MARY, name: input.member }, backlinks: {} }),
})

/** A book and a member. */
const seed = Effect.gen(function* () {
	const store = yield* EventStore
	const { ids } = yield* store.append(
		DraftEventChain.create(libraryRegistry)
			.add("book", { tag: "BookAdded", payload: BOOK, backlinks: {} })
			.add("mary", { tag: "MemberRegistered", payload: MARY, backlinks: {} })
	)
	return ids
})

describe("Commands.run (AE08)", () => {
	it.effect("succeeds with ids by name, all in chain order and appended", () =>
		Effect.gen(function* () {
			const first = yield* Commands.run(AddBook, { title: "Metis", member: "Mary" })
			const book: EventIdBrand<"BookAdded"> = first.ids.book
			const member: EventIdBrand<"MemberRegistered"> = first.ids.member
			expect(first.all).toEqual([book, member])
			expect(first.appended).toEqual([book, member])
			expect(first.reply).toBeUndefined()

			// The same chain again converges: the same ids, nothing stored.
			const again = yield* Commands.run(AddBook, { title: "Metis", member: "Mary" })
			expect(again.ids).toEqual(first.ids)
			expect(again.all).toEqual(first.all)
			expect(again.appended).toEqual([])
			expect(again.position).toBe(first.position)
		}).pipe(Actor.provide(Actor.test()), Effect.provide(Memory.layer(libraryRegistry)))
	)

	it.effect("fails with the refusal, typed", () =>
		Effect.gen(function* () {
			const { book, mary } = yield* seed
			const { ids } = yield* Commands.run(LoanBook, { book, member: mary })
			expect(Object.keys(ids)).toEqual(["loan"])

			const refused = yield* Effect.flip(Commands.run(LoanBook, { book, member: mary }))
			const typed: CommandDomainError | CommandInfrastructureError = refused
			expect(typed).toMatchObject({ _tag: "RequirementFailed", requirementName: "NotOnLoan", errorTypeName: "BookOnLoan" })
			const failed = refused as RequirementFailed
			expect(failed.violations.map((violation) => violation.errorTypeName)).toEqual(["BookOnLoan"])
		}).pipe(Actor.provide(Actor.test()), Effect.provide(Memory.layer(libraryRegistry)))
	)

	it.effect("fails with an input that does not decode", () =>
		Effect.gen(function* () {
			const { mary } = yield* seed
			const refused = yield* Effect.flip(Commands.run(LoanBook, { book: mary, member: mary }))
			expect(refused._tag).toBe("SchemaError")
		}).pipe(Actor.provide(Actor.test()), Effect.provide(Memory.layer(libraryRegistry)))
	)
})

describe("Commands.plan", () => {
	it.effect("answers what a run would append, appends nothing, and the run then appends exactly that", () =>
		Effect.gen(function* () {
			const store = yield* EventStore
			const { book, mary } = yield* seed
			const loans = store.count(Filter.tag("BookLoaned"))
			expect(yield* loans).toBe(0)

			const planned = yield* Commands.plan(LoanBook, { book, member: mary })
			expect(planned.events).toEqual([
				{ name: "loan", tag: "BookLoaned", payload: {}, backlinks: { book, member: mary } },
			])
			expect(planned.requirements).toEqual(["NotOnLoan"])
			expect(planned.at).toBeDefined()
			expect(yield* loans).toBe(0)

			const ran = yield* Commands.run(LoanBook, { book, member: mary })
			expect(Object.keys(ran.ids)).toEqual(["loan"])
			expect(yield* loans).toBe(1)
		}).pipe(Actor.provide(Actor.test()), Effect.provide(Memory.layer(libraryRegistry)))
	)

	it.effect("refuses as a run refuses", () =>
		Effect.gen(function* () {
			const { book, mary } = yield* seed
			yield* Commands.run(LoanBook, { book, member: mary })
			const refused = yield* Effect.flip(Commands.plan(LoanBook, { book, member: mary }))
			expect(refused).toMatchObject({ _tag: "RequirementFailed", errorTypeName: "BookOnLoan" })
			expect((yield* Effect.flip(Commands.plan(LoanBook, { book: mary, member: mary })))._tag).toBe("SchemaError")
		}).pipe(Actor.provide(Actor.test()), Effect.provide(Memory.layer(libraryRegistry)))
	)
})
