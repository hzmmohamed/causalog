/**
 * #497 (G3e): a command's input and a query's parameters are decoded at run time, and one that does not
 * decode fails as `InputInvalid`, naming the command or query, the field and what it should be (CM-3,
 * QR-1, DX-6). `Commands.run`, `plan` and `runPlan` take the decoded input, and still check it.
 */
import { expect, it } from "@effect/vitest"
import { Cause, Effect, Exit, Schema as S, Stream } from "effect"

import * as Actor from "../Actor.js"
import * as Commands from "../Commands.js"
import { EventStore } from "../EventStore.js"
import * as Causalog from "../index.js"
import { Memory } from "../memory.js"
import * as Model from "../Model.js"
import * as Queries from "../Queries.js"
import { LoanBook, OpenLoans } from "../../examples/library/commands-lending.js"
import { libraryRegistry, seedLibrary } from "./libraryFixture.js"

const { Command, Filter } = Model.kit(libraryRegistry)

/** Every event of the library: what the store holds, by count. */
const everything = Filter.tag(["BookAdded", "MemberRegistered", "BookLoaned", "BookReturned"])
const stored = Effect.gen(function* () {
	const store = yield* EventStore
	return yield* store.count(everything)
})

/** Adds a book titled by its input; `copies` is a finite number decoded from a string. */
const AddCopies = Command.make("AddCopies", {
	description: "Adds a book, with how many copies of it the library holds.",
	offline: true,
	input: { title: S.String, copies: S.FiniteFromString },
	emits: ["BookAdded"],
	handle: (input, chain) =>
		chain.add("book", { tag: "BookAdded", payload: { title: input.title, isbn: "978-0441013593" }, backlinks: {} }),
})

it.effect.fails("#497: a command's input that does not decode fails as InputInvalid, naming the command and the field", () =>
	Effect.gen(function* () {
		const { member } = yield* seedLibrary
		const before = yield* stored

		const refused = yield* Effect.flip(Commands.run(LoanBook, { book: "nope" as never, member }))
		expect(refused._tag).toBe("InputInvalid")
		// @ts-expect-error #497: not built yet
		const invalid = refused as Causalog.InputInvalid
		expect(invalid.command).toBe("LoanBook")
		expect(invalid.path).toEqual(["book"])
		expect(invalid.message).toContain("LoanBook")
		expect(invalid.message).toContain("book")
		expect(invalid.message).toContain("BookAdded")

		// A member's id where a book's is expected.
		const wrongTag = yield* Effect.flip(Commands.run(LoanBook, { book: member as never, member }))
		expect(wrongTag._tag).toBe("InputInvalid")
		// @ts-expect-error #497: not built yet
		const wrong = wrongTag as Causalog.InputInvalid
		expect(wrong.path).toEqual(["book"])
		expect(wrong.message).toContain("BookAdded")

		// A plan decodes as a run does.
		const planned = yield* Effect.flip(Commands.plan(LoanBook, { book: "nope" as never, member }))
		expect(planned._tag).toBe("InputInvalid")
		// @ts-expect-error #497: not built yet
		const plannedInvalid = planned as Causalog.InputInvalid
		expect(plannedInvalid.command).toBe("LoanBook")
		expect(plannedInvalid.path).toEqual(["book"])
		expect(plannedInvalid.message).toBe(invalid.message)

		expect(yield* stored).toBe(before)
	}).pipe(Actor.provide(Actor.test()), Effect.provide(Memory.layer(libraryRegistry)))
)

it.effect.fails("#497: run, plan and runPlan take the decoded input, and still decode it at run time", () =>
	Effect.gen(function* () {
		// @ts-expect-error #497: not built yet
		const ran = yield* Commands.run(AddCopies, { title: "Dune", copies: 3 })
		expect(Object.keys(ran.ids)).toEqual(["book"])

		// @ts-expect-error #497: not built yet
		const planned = yield* Commands.plan(AddCopies, { title: "Dune", copies: 3 })
		// @ts-expect-error #497: not built yet
		const fromPlan = yield* Commands.runPlan(AddCopies, { title: "Dune", copies: 3 }, planned)
		expect(fromPlan.ids.book).toBe(ran.ids.book)

		// @ts-expect-error #497: not built yet
		const refused = yield* Effect.flip(Commands.run(AddCopies, { title: "Dune", copies: Number.NaN }))
		expect(refused._tag).toBe("InputInvalid")
		// @ts-expect-error #497: not built yet
		const invalid = refused as Causalog.InputInvalid
		expect(invalid.path).toEqual(["copies"])
	}).pipe(Actor.provide(Actor.test()), Effect.provide(Memory.layer(libraryRegistry)))
)

/** The failure of an exit that failed with no defect; a defect or a success fails the test. */
const failureOf = <A, E>(exit: Exit.Exit<A, E>): unknown => {
	expect(Exit.isFailure(exit)).toBe(true)
	if (!Exit.isFailure(exit)) throw new Error("expected a failure")
	expect(Cause.hasDies(exit.cause)).toBe(false)
	return Cause.squash(exit.cause)
}

it.effect.fails("#497: a query's parameters are decoded at run time, and a wrong one fails as InputInvalid", () =>
	Effect.gen(function* () {
		const { book, loan } = yield* seedLibrary

		const notAnId = failureOf(yield* Effect.exit(Queries.run(OpenLoans, { book: 42 } as never)))
		expect(notAnId).toMatchObject({ _tag: "InputInvalid" })
		// @ts-expect-error #497: not built yet
		const invalid = notAnId as Causalog.InputInvalid
		expect(invalid.query).toBe("OpenLoans")
		expect(invalid.path).toEqual(["book"])
		expect(invalid.message).toContain("OpenLoans")
		expect(invalid.message).toContain("book")
		expect(invalid.message).toContain("BookAdded")

		const missing = failureOf(yield* Effect.exit(Queries.run(OpenLoans, {} as never)))
		expect(missing).toMatchObject({ _tag: "InputInvalid" })
		// @ts-expect-error #497: not built yet
		const missingInvalid = missing as Causalog.InputInvalid
		expect(missingInvalid.path).toEqual(["book"])
		expect(missingInvalid.message).toContain("book")
		expect(missingInvalid.message).toMatch(/missing/i)

		const watched = failureOf(
			yield* Effect.exit(Stream.runCollect(Stream.take(Queries.watch(OpenLoans, { book: 42 } as never), 1)))
		)
		expect(watched).toMatchObject({ _tag: "InputInvalid" })
		// @ts-expect-error #497: not built yet
		const watchedInvalid = watched as Causalog.InputInvalid
		expect(watchedInvalid.query).toBe("OpenLoans")
		expect(watchedInvalid.path).toEqual(["book"])
		expect(watchedInvalid.message).toBe(invalid.message)

		const answer = yield* Queries.run(OpenLoans, { book })
		expect(answer.value).toEqual([loan])
	}).pipe(Effect.provide(Memory.layer(libraryRegistry)))
)
