// Step 5 of the guide (docs-site/guide/verify.md): the model, its rule, and what `Verify.model` checks.
import { Effect } from "effect"
import { Commands, Model, Rule } from "graph-eventstore"

import { BookAdded, commands, LoanBook, LoansOfBook, MemberRegistered, openLoans } from "./commands.ts"
import { library } from "./events.ts"
import { queries } from "./queries.ts"

// #region model
/** A rule holds over every event of a tag, after any sequence of commands, on one store or after a merge. */
export const OneOpenLoanPerBook = Rule.always("OneOpenLoanPerBook", {
	over: LoansOfBook,
	forEach: "BookAdded",
	holds: (entries) => openLoans(entries).length <= 1,
	// Two offline desks could each lend the same copy: the rule needs coordination, so `LoanBook` runs online.
	underMerge: "needsCoordination",
})

export const Library = Model.make("Library", {
	events: library,
	commands,
	queries,
	rules: [OneOpenLoanPerBook],
})
// #endregion model

// #region verify
/** What every checked sequence starts from: a book and a member, written as the commands a client runs. */
export const setup = Effect.gen(function* () {
	const book = (yield* Commands.run(BookAdded, { title: "Seeing Like a State", isbn: "978-0300078152" })).ids.bookAdded
	const member = (yield* Commands.run(MemberRegistered, { name: "Mary" })).ids.memberRegistered
	return { book, member }
}).pipe(Effect.orDie)

/** The setup and a loan, so `BookReturned`, whose input names a loan, is probed too. */
export const probeSetup = Effect.gen(function* () {
	const { book, member } = yield* setup
	yield* Commands.run(LoanBook, { book, member, day: "2026-12-14" })
}).pipe(Effect.orDie)

/** The budget: small enough to run in about a second. */
export const verifyOptions = {
	setup,
	probeSetup,
	commands: { depth: 2, staleness: 1 },
	replicas: { count: 2, schedules: 4, steps: 6, seed: 1 },
	walks: { count: 8, length: 4, seed: 1 },
	orders: { histories: 4, maxEvents: 6 },
	storeLaws: { histories: 4, maxEvents: 6 },
} as const
// #endregion verify
