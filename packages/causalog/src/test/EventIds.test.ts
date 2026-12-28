/**
 * #532 (G4g): an id's schema, `Id(tag)` from the kit, turns text from a request into an id: `parse` and
 * `parseSync` check its form, read no store, and fail as `InputInvalid` naming the tag (RG-12, QR-1). An id
 * that does not decode as a command's input or a query's parameter is still named by its tag.
 */
import { expect, it } from "@effect/vitest"
import { Cause, Effect, Exit } from "effect"

import * as Actor from "../Actor.js"
import * as Commands from "../Commands.js"
import * as Causalog from "../index.js"
import { Memory } from "../memory.js"
import * as Model from "../Model.js"
import * as Queries from "../Queries.js"
import { LoanBook, OpenLoans } from "../../examples/library/commands-lending.js"
import { libraryRegistry, seedLibrary } from "./libraryFixture.js"

/** The value an exit succeeded with; fails the test when it did not. */
const successOf = <A, E>(exit: Exit.Exit<A, E>): A => {
	expect(Exit.isSuccess(exit)).toBe(true)
	if (!Exit.isSuccess(exit)) throw new Error("expected a success")
	return exit.value
}

/** The error an exit failed with (not a defect); fails the test when it succeeded. */
const failureOf = <A, E>(exit: Exit.Exit<A, E>): unknown => {
	expect(Exit.isFailure(exit)).toBe(true)
	if (!Exit.isFailure(exit)) throw new Error("expected a failure")
	expect(Cause.hasDies(exit.cause)).toBe(false)
	return Cause.squash(exit.cause)
}

/** What `f` throws; fails the test when it returns. */
const thrownBy = (f: () => unknown): unknown => {
	try {
		f()
	} catch (error) {
		return error
	}
	throw new Error("expected a throw")
}

/** An `InputInvalid`'s fields, read from an unknown value. */
const invalid = (value: unknown) => value as Causalog.InputInvalid

it.effect.fails("#532: Id(tag).parse checks an id's form and fails as InputInvalid, reading no store", () =>
	Effect.gen(function* () {
		const { book, member } = yield* seedLibrary
		const { Id } = Model.kit(libraryRegistry)

		// Each parse runs outside any layer, so it reads no store.
		// @ts-expect-error #532: not built yet
		const parsedBook = Effect.runSyncExit(Id("BookAdded").parse(book))
		expect(successOf(parsedBook)).toBe(book)

		// The form is checked, not the tag: Id.existing checks the store.
		// @ts-expect-error #532: not built yet
		const memberAsBook = Effect.runSyncExit(Id("BookAdded").parse(member))
		expect(successOf(memberAsBook)).toBe(member)

		// @ts-expect-error #532: not built yet
		const notAnId = failureOf(Effect.runSyncExit(Id("BookAdded").parse("not-an-id")))
		expect(invalid(notAnId)._tag).toBe("InputInvalid")
		expect(invalid(notAnId).path).toEqual([])
		expect(invalid(notAnId).message).toContain("BookAdded")

		// @ts-expect-error #532: not built yet
		const aNumber = failureOf(Effect.runSyncExit(Id("BookAdded").parse(42)))
		expect(invalid(aNumber)._tag).toBe("InputInvalid")
		expect(invalid(aNumber).path).toEqual([])
		expect(invalid(aNumber).message).toContain("BookAdded")

		// Second set: another tag.
		// @ts-expect-error #532: not built yet
		const parsedMember = Effect.runSyncExit(Id("MemberRegistered").parse(member))
		expect(successOf(parsedMember)).toBe(member)

		// @ts-expect-error #532: not built yet
		const nope = failureOf(Effect.runSyncExit(Id("MemberRegistered").parse("bnope!")))
		expect(invalid(nope)._tag).toBe("InputInvalid")
		expect(invalid(nope).message).toContain("MemberRegistered")
	}).pipe(Effect.provide(Memory.layer(libraryRegistry)))
)

it.effect.fails("#532: Id(tag).parseSync returns the id or throws InputInvalid", () =>
	Effect.gen(function* () {
		const { book, member } = yield* seedLibrary
		const { Id } = Model.kit(libraryRegistry)

		// @ts-expect-error #532: not built yet
		expect(Id("BookAdded").parseSync(book)).toBe(book)

		// @ts-expect-error #532: not built yet
		const notAnId = thrownBy(() => Id("BookAdded").parseSync("not-an-id"))
		expect(invalid(notAnId)._tag).toBe("InputInvalid")
		expect(invalid(notAnId).message).toContain("BookAdded")

		// Second set: another tag.
		// @ts-expect-error #532: not built yet
		expect(Id("MemberRegistered").parseSync(member)).toBe(member)

		// @ts-expect-error #532: not built yet
		const aNumber = thrownBy(() => Id("MemberRegistered").parseSync(42))
		expect(invalid(aNumber)._tag).toBe("InputInvalid")
		expect(invalid(aNumber).message).toContain("MemberRegistered")
	}).pipe(Effect.provide(Memory.layer(libraryRegistry)))
)

it.effect("#532: an id that does not decode is still named by its tag", () =>
	Effect.gen(function* () {
		const { book, member } = yield* seedLibrary

		const notABook = yield* Effect.flip(Queries.run(OpenLoans, { book: 42 as never }))
		expect(notABook._tag).toBe("InputInvalid")
		expect(invalid(notABook).message).toContain('parameter "book" (an id of a BookAdded event)')

		// Second set: a command's input field, and an id of the wrong tag.
		const notAMember = yield* Effect.flip(Commands.run(LoanBook, { book, member: 42 as never }))
		expect(notAMember._tag).toBe("InputInvalid")
		expect(invalid(notAMember).message).toContain('input field "member" (an id of a MemberRegistered event)')

		const memberAsBook = yield* Effect.flip(Commands.run(LoanBook, { book: member as never, member }))
		expect(memberAsBook._tag).toBe("InputInvalid")
		expect(invalid(memberAsBook).message).toContain("has tag MemberRegistered, expected BookAdded")
	}).pipe(Actor.provide(Actor.test()), Effect.provide(Memory.layer(libraryRegistry)))
)
