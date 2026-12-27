// docs-site/guide/commands.md: running the commands of `src/commands.ts` on the memory store; the second loan of a
// book on loan is refused by `BookIsAvailable`.
import { Effect, Result } from "effect"
import { Actor, Commands, EventStore } from "causalog"
import { Memory } from "causalog/memory"
import { describe, expect, it } from "vitest"

import { BookAdded, LoanBook, MemberRegistered, ReturnBook, ReturnBookOnLoan } from "../src/commands.ts"
import { library } from "../src/events.ts"

// #region run
const lending = Effect.gen(function* () {
	const book = (yield* Commands.run(BookAdded, { title: "Seeing Like a State", isbn: "978-0300078152" })).ids.bookAdded
	const mary = (yield* Commands.run(MemberRegistered, { name: "Mary" })).ids.memberRegistered
	const ali = (yield* Commands.run(MemberRegistered, { name: "Ali" })).ids.memberRegistered

	const loan = (yield* Commands.run(LoanBook, { book, member: mary, day: "2026-12-14" })).ids.loan
	// The book is on loan: the requirement refuses, and nothing is appended.
	const refused = yield* Effect.result(Commands.run(LoanBook, { book, member: ali, day: "2026-12-14" }))

	yield* Commands.run(ReturnBook, { loan })
	// Returned: Ali may borrow it now.
	const again = yield* Commands.run(LoanBook, { book, member: ali, day: "2026-12-21" })
	return { loan, refused, again }
}).pipe(Actor.provide(Actor.test()), Effect.provide(Memory.layer(library)))
// #endregion run

// #region catch
const catching = Effect.gen(function* () {
	const book = (yield* Commands.run(BookAdded, { title: "Metis", isbn: "978-0000000002" })).ids.bookAdded
	const mary = (yield* Commands.run(MemberRegistered, { name: "Mary" })).ids.memberRegistered
	const ali = (yield* Commands.run(MemberRegistered, { name: "Ali" })).ids.memberRegistered
	yield* Commands.run(LoanBook, { book, member: mary, day: "2026-12-14" })

	// A refusal is an error tagged by the name `refuse` gave it: catch it by that name.
	return yield* Commands.run(LoanBook, { book, member: ali, day: "2026-12-14" }).pipe(
		Effect.map(({ ids }) => `lent: ${ids.loan}`),
		Effect.catchTag("BookAlreadyLoaned", (refused) => Effect.succeed(`not lent: ${refused.message}`))
	)
}).pipe(Actor.provide(Actor.test()), Effect.provide(Memory.layer(library)))
// #endregion catch

describe("commands", () => {
	it("lends, refuses a book on loan, and lends again after the return", async () => {
		const { loan, refused, again } = await Effect.runPromise(lending)
		expect(Result.isFailure(refused)).toBe(true)
		if (Result.isFailure(refused)) {
			expect(refused.failure).toMatchObject({ _tag: "BookAlreadyLoaned", message: "This book is on loan." })
		}
		expect(again.ids.loan).not.toBe(loan)
	})

	it("catches a refusal by its name", async () => {
		expect(await Effect.runPromise(catching)).toBe("not lent: This book is on loan.")
	})

	it("returns a book by the loan its requirement saw", async () => {
		const { loan, returned } = await Effect.runPromise(
			Effect.gen(function* () {
				const book = (yield* Commands.run(BookAdded, { title: "Seeing Like a State", isbn: "978-0300078152" })).ids.bookAdded
				const mary = (yield* Commands.run(MemberRegistered, { name: "Mary" })).ids.memberRegistered
				const loan = (yield* Commands.run(LoanBook, { book, member: mary, day: "2026-12-14" })).ids.loan
				const returned = (yield* Commands.run(ReturnBookOnLoan, { book })).ids.return
				const store = yield* EventStore.for(library)
				return { loan, returned: yield* store.getById(returned) }
			}).pipe(Actor.provide(Actor.test()), Effect.provide(Memory.layer(library)))
		)
		expect(returned.backlinks).toEqual({ loan })
	})
})
