// docs-site/guide/queries.md: the queries of `src/queries.ts` answer from what the commands appended.
import { Effect, Queue, Stream } from "effect"
import { Actor, Commands, Queries } from "causalog"
import { Memory } from "causalog/memory"
import { describe, expect, it } from "vitest"

import { BookAdded, LoanBook, MemberRegistered, ReturnBook, openLoans } from "../src/commands.ts"
import { library } from "../src/events.ts"
import { EverLoaned, LoansOfMember } from "../src/queries.ts"
import { LoansOfBook } from "../src/commands.ts"

// #region run
const reading = Effect.gen(function* () {
	const book = (yield* Commands.run(BookAdded, { title: "Seeing Like a State", isbn: "978-0300078152" })).ids.bookAdded
	const unread = (yield* Commands.run(BookAdded, { title: "The Death and Life of Great American Cities", isbn: "978-0679741954" })).ids.bookAdded
	const mary = (yield* Commands.run(MemberRegistered, { name: "Mary" })).ids.memberRegistered
	const loaned = yield* Commands.run(LoanBook, { book, member: mary, day: "2026-12-14" })
	yield* Commands.run(ReturnBook, { loan: loaned.ids.loan })

	const marys = yield* Queries.run(LoansOfMember, { member: mary })
	const history = yield* Queries.run(LoansOfBook, { book })
	// `after`: answer only once the store holds the command's events (a command's result is a commit token).
	const ever = yield* Queries.run(EverLoaned, { book }, { after: loaned })
	const never = yield* Queries.run(EverLoaned, { book: unread })
	return { book, loan: loaned.ids.loan, marys: marys.value, open: openLoans(history.value), ever: ever.value, never: never.value }
}).pipe(Actor.provide(Actor.test()), Effect.provide(Memory.layer(library)))
// #endregion run

// #region watch
const watching = Effect.gen(function* () {
	const book = (yield* Commands.run(BookAdded, { title: "Seeing Like a State", isbn: "978-0300078152" })).ids.bookAdded
	const mary = (yield* Commands.run(MemberRegistered, { name: "Mary" })).ids.memberRegistered
	// The answer now, then one each time an append changes what the query reads.
	const answers = yield* Stream.toQueue(Queries.watch(EverLoaned, { book }), { capacity: "unbounded" })
	const before = yield* Queue.take(answers)
	const loaned = yield* Commands.run(LoanBook, { book, member: mary, day: "2026-12-14" })
	const after = yield* Queue.take(answers)
	return { before: before.value, after: after.value, frontier: after.frontier, token: loaned.position }
}).pipe(Effect.scoped, Actor.provide(Actor.test()), Effect.provide(Memory.layer(library)))
// #endregion watch

describe("queries", () => {
	it("answer from the events their sources select", async () => {
		const result = await Effect.runPromise(reading)
		expect(result.marys).toEqual([{ loan: result.loan, book: result.book }])
		expect(result.open).toEqual([])
		expect(result.ever).toBe(true)
		expect(result.never).toBe(false)
	})

	it("watch: answer again when an append changes what they read", async () => {
		const result = await Effect.runPromise(watching)
		expect(result.before).toBe(false)
		expect(result.after).toBe(true)
		expect(result.frontier).toBe(result.token)
	})
})
