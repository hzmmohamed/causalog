/**
 * #497 (G3e, AP-9): `Api.make` refuses what it cannot expose with a tagged `ApiInvalid` whose message is
 * true and says what to list where.
 */
import { expect, it } from "@effect/vitest"
import { Schema as S } from "effect"
import { Model } from "causalog"

import { Api } from "../index.js"
import { AddBook, library, libraryRegistry } from "./fixture.js"

const { Command } = Model.kit(libraryRegistry)

/** What `make` throws; a `make` that does not throw fails the test. */
const thrownBy = (make: () => unknown): { readonly _tag?: unknown; readonly message: string } => {
	try {
		make()
	} catch (error) {
		return error as { readonly _tag?: unknown; readonly message: string }
	}
	throw new Error("expected Api.make to throw")
}

/** A command named as the model's AddBook, made a second time: another definition. */
const AddBookAgain = Command.make("AddBook", {
	description: "Add a book, with the member who brought it.",
	offline: true,
	input: { title: S.String, member: S.String },
	emits: ["BookAdded", "MemberRegistered"],
	handle: (input, chain) =>
		chain
			.add("book", { tag: "BookAdded", payload: { title: input.title }, backlinks: {} })
			.add("member", { tag: "MemberRegistered", payload: { name: input.member }, backlinks: {} }),
})

/** A command the model does not hold. */
const Shelve = Command.make("Shelve", {
	description: "Add a book.",
	offline: true,
	input: { title: S.String },
	emits: ["BookAdded"],
	handle: (input, chain) => chain.add("book", { tag: "BookAdded", payload: { title: input.title }, backlinks: {} }),
})

it.fails("#497: Api.make refuses with a tagged error that says what to list where", () => {
	const another = thrownBy(() => Api.make(library, { expose: { commands: [AddBookAgain] as never } }))
	expect(another._tag).toBe("ApiInvalid")
	expect(another.message).toContain("AddBook")
	expect(another.message).toMatch(/different/)
	expect(another.message).not.toMatch(/has no command/)
	expect(another.message).toContain("Model.make")
	expect(another.message).toContain("commands")

	const missing = thrownBy(() => Api.make(library, { expose: { commands: [Shelve] as never } }))
	expect(missing._tag).toBe("ApiInvalid")
	expect(missing.message).toContain("Shelve")
	expect(missing.message).toContain("Model.make")
	expect(missing.message).toContain("commands")

	const twice = thrownBy(() => Api.make(library, { expose: { commands: [AddBook, AddBook] } }))
	expect(twice._tag).toBe("ApiInvalid")
	expect(twice.message).toContain("AddBook")
})
