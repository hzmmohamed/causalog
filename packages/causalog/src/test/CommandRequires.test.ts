/**
 * #503 (CM-8): a `requires` list that branches on the input is refused when the command is defined, where the
 * stand-in inputs see the branch; a branch they cannot see is still refused when the command runs (DR-69).
 */
import { describe, expect, it } from "@effect/vitest"
import { Cause, Effect, Exit, Schema as S } from "effect"

import { DraftEventChain } from "../DraftEventChain.js"
import { EventStore } from "../EventStore.js"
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

const MembersLoans = Query.make("MembersLoans", {
	description: "A member's loans.",
	params: { member: Id("MemberRegistered") },
	sources: ({ member }) => Filter.tag("BookLoaned").tracesTo(member, { via: "member" }),
	fold: (f) => f.count(),
})

const NotOnLoan = Requirements.make("NotOnLoan", {
	over: Loans,
	holds: (loans) => loans === 0,
	otherwise: Requirement.refuse("BookOnLoan", "The book is on loan."),
})

const NoLoansYet = Requirements.make("NoLoansYet", {
	over: MembersLoans,
	holds: (loans) => loans === 0,
	otherwise: Requirement.refuse("MemberHasALoan", "The member has a loan."),
})

/** A book and a member. */
const seed = Effect.gen(function* () {
	const store = yield* EventStore
	const { ids } = yield* store.append(
		DraftEventChain.make(libraryRegistry)
			.add("book", { tag: "BookAdded", payload: BOOK, backlinks: {} })
			.add("mary", { tag: "MemberRegistered", payload: MARY, backlinks: {} })
	)
	return ids
})

/** The message of the error `f` throws, or undefined when it throws none. */
const thrown = (f: () => unknown): string | undefined => {
	try {
		f()
		return undefined
	} catch (error) {
		return error instanceof Error ? error.message : String(error)
	}
}

describe("#503: a requires list read at definition (CM-8)", () => {
	it.fails("#503: a requires list that branches on the input is refused when the command is defined", () => {
		const urgent = thrown(() =>
			Command.make("Urgent", {
				description: "Lists another requirement for urgent loans: not allowed.",
				offline: false,
				input: { book: Id.existing("BookAdded"), member: Id.existing("MemberRegistered"), urgent: S.Boolean },
				requires: (input) =>
					input.urgent ? [NoLoansYet.for({ member: input.member })] : [NotOnLoan.for({ book: input.book })],
				emits: ["BookLoaned"],
				handle: (input, chain) =>
					chain.add("loan", { tag: "BookLoaned", payload: {}, backlinks: { book: input.book, member: input.member } }),
			})
		)
		expect(urgent).toBeDefined()
		expect(urgent).toContain("Urgent")
		expect(urgent).toContain("NoLoansYet")
		expect(urgent).toContain("NotOnLoan")

		// Second set: a comparison the stand-in alone does not see.
		const strict = thrown(() =>
			Command.make("Strict", {
				description: "Lists another requirement for strict loans: not allowed.",
				offline: false,
				input: { book: Id.existing("BookAdded"), member: Id.existing("MemberRegistered"), strict: S.Boolean },
				requires: (input) =>
					input.strict === true ? [NoLoansYet.for({ member: input.member })] : [NotOnLoan.for({ book: input.book })],
				emits: ["BookLoaned"],
				handle: (input, chain) =>
					chain.add("loan", { tag: "BookLoaned", payload: {}, backlinks: { book: input.book, member: input.member } }),
			})
		)
		expect(strict).toBeDefined()
		expect(strict).toContain("Strict")
		expect(strict).toContain("NoLoansYet")
		expect(strict).toContain("NotOnLoan")
	})

	it.effect("#503: a branch the definition cannot see is still refused when the command runs", () =>
		Effect.gen(function* () {
			// Every stand-in compares false with 2: the definition reads NotOnLoan's list.
			const Counted = Command.make("Counted", {
				description: "Lists another requirement above a count: not allowed.",
				offline: false,
				input: { book: Id.existing("BookAdded"), member: Id.existing("MemberRegistered"), count: S.Number },
				requires: (input) =>
					input.count > 2 ? [NoLoansYet.for({ member: input.member })] : [NotOnLoan.for({ book: input.book })],
				emits: ["BookLoaned"],
				handle: (input, chain) =>
					chain.add("loan", { tag: "BookLoaned", payload: {}, backlinks: { book: input.book, member: input.member } }),
			})
			const { book, mary } = yield* seed
			const low = yield* Counted.execute({ book, member: mary, count: 1 })
			expect(low._tag).toBe("Success")
			const high = yield* Effect.exit(Counted.execute({ book, member: mary, count: 5 }))
			expect(Exit.isFailure(high) && Cause.hasDies(high.cause)).toBe(true)
			const defect = Exit.isFailure(high) ? String(Cause.squash(high.cause)) : ""
			expect(defect).toContain("requires returned [NoLoansYet]")
		}).pipe(Effect.provide(Memory.layer(libraryRegistry)))
	)
})
