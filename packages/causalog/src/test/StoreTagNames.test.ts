/**
 * #495 (G3c): the tags a store raises, named by the rule (X-4): a missing parent is `CausalParentMissing`, a
 * replica whose content does not hash to its id `ContentAddressMismatched`. And a refused append stores nothing,
 * whatever its tag.
 */
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect } from "effect"

import { DraftEventChain } from "../DraftEventChain.js"
import { hashEvent, toWireEventId } from "../EventHash.js"
import { EventStore } from "../EventStore.js"
import { tag } from "../Filter.js"
import { Memory } from "../memory.js"
import { Hub, SyncInbox } from "../SyncPorts.js"
import { BOOK, libraryRegistry, seedLibrary } from "./libraryFixture.js"

const at = DateTime.makeUnsafe("2020-01-01T00:00:00Z")

/** A validly-shaped content address of `tag`, never appended here. */
const absentId = (eventTag: string, payload: unknown) =>
	toWireEventId(hashEvent({ tag: eventTag, payload, occurredAt: at, backlinks: {} }))

/** A hub that answers every fetch with `answer(eventId)`; it does nothing else. */
const hubAnswering = (answer: Hub["Service"]["fetchEvent"]): Hub["Service"] =>
	Hub.of({
		handshake: () => Effect.die("this hub only fetches"),
		submit: () => Effect.die("this hub only fetches"),
		fetchByFilter: () => Effect.die("this hub only fetches"),
		fetchAliases: () => Effect.die("this hub only fetches"),
		fetchEvent: answer,
	})

describe("#495: the tags a store raises", () => {
	it.effect.fails("#495: a missing parent and a tampered replica are named by the rule", () =>
		Effect.gen(function* () {
			const store = yield* EventStore
			const ids = yield* seedLibrary

			// A backlink to an id no store holds: the id, and the key that names it.
			const absentBook = absentId("BookAdded", BOOK)
			const loanOfAbsent = yield* store
				.append(
					DraftEventChain.create(libraryRegistry).add({
						tag: "BookLoaned",
						payload: {},
						backlinks: { book: absentBook as unknown as typeof ids.book, member: ids.member },
					})
				)
				.pipe(Effect.flip)
			expect(loanOfAbsent).toMatchObject({ _tag: "CausalParentMissing", id: absentBook, backlink: "book" })
			const absentLoan = absentId("BookLoaned", {})
			const returnOfAbsent = yield* store
				.append(
					DraftEventChain.create(libraryRegistry).add({
						tag: "BookReturned",
						payload: {},
						backlinks: { loan: absentLoan as unknown as typeof ids.loan },
					})
				)
				.pipe(Effect.flip)
			expect(returnOfAbsent).toMatchObject({ _tag: "CausalParentMissing", id: absentLoan, backlink: "loan" })

			// A hub that answers another payload than the requested id hashes.
			const requested = absentId("MemberRegistered", { name: "Ada" })
			const tampered = yield* (yield* SyncInbox).replicateFromRemote(requested).pipe(
				Effect.provideService(
					Hub,
					hubAnswering((eventId) =>
						Effect.succeed({
							id: eventId as never,
							tag: "MemberRegistered",
							payload: { name: "Eve" },
							backlinks: {},
							occurredAt: at,
							persistedAt: at,
						})
					)
				),
				Effect.flip
			)
			expect(tampered).toMatchObject({ _tag: "ContentAddressMismatched", requested })
			const computed = (tampered as { readonly computed?: unknown }).computed
			expect(typeof computed).toBe("string")
			expect(computed).not.toBe(requested)

			// StoreLayoutNotMigrated is not asserted here: the memory store keeps nothing past the process and has one
			// layout, always (`EventStoreMemory.ts`, `layout: { version: 1 }`), so it has no layout check to refuse with.
			// The Postgres store's tests cover it (the block's C6, factory).
		}).pipe(Effect.provide(Memory.layer(libraryRegistry)))
	)

	it.effect("#495: a refused append stores nothing", () =>
		Effect.gen(function* () {
			const store = yield* EventStore
			const ids = yield* seedLibrary
			const tags = ["BookAdded", "BookLoaned"] as const
			const counts = Effect.forEach(tags, (t) => store.count(tag(libraryRegistry, t)))
			const before = yield* counts

			// A two-event chain whose second event names an id no store holds.
			const refused = yield* store
				.append(
					DraftEventChain.create(libraryRegistry)
						.add("book", { tag: "BookAdded", payload: { title: "Metis", isbn: "978-0000000002" }, backlinks: {} })
						.add("loan", {
							tag: "BookLoaned",
							payload: {},
							backlinks: {
								book: absentId("BookAdded", { title: "Gone", isbn: "978-0000000001" }) as unknown as typeof ids.book,
								member: ids.member,
							},
						})
				)
				.pipe(Effect.exit)
			expect(refused._tag).toBe("Failure")
			expect(yield* counts).toEqual(before)
		}).pipe(Effect.provide(Memory.layer(libraryRegistry)))
	)
})
