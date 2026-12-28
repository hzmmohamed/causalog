/**
 * #497 (G3e, FL-4): `Filter.tag` checks its tags and backlink paths when it runs, in the words of the type
 * errors, listing what would do (DX-6); a spread copy of a filter still reads as the filter.
 */
import { expect, it } from "@effect/vitest"
import { Effect, Stream } from "effect"

import { EventStore } from "../EventStore.js"
import { Memory } from "../memory.js"
import * as Model from "../Model.js"
import { libraryRegistry, seedLibrary } from "./libraryFixture.js"

const { Filter } = Model.kit(libraryRegistry)

/** The message of what `make` throws; a `make` that does not throw fails the test. */
const thrownBy = (make: () => unknown): string => {
	try {
		make()
	} catch (error) {
		return error instanceof Error ? error.message : String(error)
	}
	throw new Error("expected it to throw")
}

it.effect("#497: Filter.tag checks its tags and paths when it runs, and says which would do", () =>
	Effect.gen(function* () {
		const { book } = yield* seedLibrary

		for (const tags of ["Nope", ["BookLoaned", "Nope"]]) {
			const message = thrownBy(() => Filter.tag(tags as never))
			expect(message).toContain("Nope")
			expect(message).toContain("BookAdded")
			expect(message).toContain("BookLoaned")
		}

		// Every argument that is not a tag of the registry is named, by its place: undefined, an array, an unknown tag.
		const several = thrownBy(() => Filter.tag("BookLoaned", undefined as never, ["BookReturned"] as never, "Nope" as never))
		expect(several).toContain("argument 2, undefined, is not a tag;")
		expect(several).toContain('argument 3, ["BookReturned"], is not a tag;')
		expect(several).toContain('argument 4, "Nope", is not a tag of the registry')
		expect(thrownBy(() => Filter.tag(undefined as never))).toContain("argument 1, undefined, is not a tag")

		const nowhere = thrownBy(() => Filter.tag("BookLoaned").tracesTo(book, { via: "nope.x" } as never))
		expect(nowhere).toContain("nope.x")
		expect(nowhere).toMatch(/\bbook\b/)
		expect(nowhere).toMatch(/\bmember\b/)

		// "book" leads from BookLoaned, not from BookReturned.
		const onOne = thrownBy(() => Filter.tag("BookLoaned", "BookReturned").tracesTo(book, { via: "book" } as never))
		expect(onOne).toContain("BookReturned")
	}).pipe(Effect.provide(Memory.layer(libraryRegistry)))
)

it.effect("#497: a spread copy of a filter reads the same events as the filter", () =>
	Effect.gen(function* () {
		const { book, loan } = yield* seedLibrary
		const store = yield* EventStore
		const filter = Filter.tag("BookLoaned").tracesTo(book, { via: "book" })
		const copy = { ...filter }

		const read = Array.from(yield* Stream.runCollect(yield* store.query(filter)))
		const readCopy = Array.from(yield* Stream.runCollect(yield* store.query(copy)))
		expect(read.map((event) => event.id)).toEqual([loan])
		expect(readCopy.map((event) => event.id)).toEqual([loan])
	}).pipe(Effect.provide(Memory.layer(libraryRegistry)))
)
