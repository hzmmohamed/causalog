// docs-site/guide/events.md: the registry of `src/events.ts`, its domains and identity modes, and an event recorded and read back.
import { Effect } from "effect"
import { Actor, Commands, EventStore } from "causalog"
import { Memory } from "causalog/memory"
import { describe, expect, it } from "vitest"

import { BookAdded } from "../src/commands.ts"
import { library } from "../src/events.ts"

describe("events", () => {
	it("declares four events in two domains", () => {
		const events = library.events as Record<string, { readonly domain?: string }>
		expect(Object.fromEntries(Object.entries(events).map(([tag, e]) => [tag, e.domain]))).toEqual({
			BookAdded: "Catalog",
			MemberRegistered: "Catalog",
			BookLoaned: "Lending",
			BookReturned: "Lending",
		})
	})

	it("declares what makes two recordings one fact", () => {
		const identity = (tag: string) => (library.events as Record<string, { readonly identity?: unknown }>)[tag]!.identity
		expect(identity("BookAdded")).toEqual({ key: ["isbn"] })
		expect(identity("BookLoaned")).toEqual({ key: ["book", "member", "day"] })
	})

	it("appends a recorded fact and reads it back by id", async () => {
		const title = await Effect.runPromise(
			Effect.gen(function* () {
				const { ids } = yield* Commands.run(BookAdded, { title: "Seeing Like a State", isbn: "978-0300078152" })
				const store = yield* EventStore
				const event = yield* store.getById(ids.bookAdded)
				return (event.payload as { readonly title: string }).title
			}).pipe(Actor.provide(Actor.test()), Effect.provide(Memory.layer(library)))
		)
		expect(title).toBe("Seeing Like a State")
	})
})
