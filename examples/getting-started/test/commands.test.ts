// docs-site/guide/commands.md: running the commands of `src/commands.ts` on the memory store; the second loan of a
// book on loan is refused by `BookIsAvailable`.
import { Effect, Result } from "effect"
import { Commands } from "graph-eventstore"
import { Memory } from "graph-eventstore/memory"
import { describe, expect, it } from "vitest"

import { BookAdded, LoanBook, MemberRegistered, ReturnBook } from "../src/commands.ts"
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
}).pipe(Effect.provide(Memory.layer(library)))
// #endregion run

describe("commands", () => {
	it("lends, refuses a book on loan, and lends again after the return", async () => {
		const { loan, refused, again } = await Effect.runPromise(lending)
		expect(Result.isFailure(refused)).toBe(true)
		if (Result.isFailure(refused)) {
			expect(refused.failure).toMatchObject({ errorTypeName: "BookAlreadyLoaned", message: "This book is on loan." })
		}
		expect(again.ids.loan).not.toBe(loan)
	})
})
