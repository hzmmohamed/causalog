/**
 * #367 (G4a, RG-1): a read event names its edges `backlinks`, the word a draft writes them with; and in an
 * `addBacklink` migration (P-5) `backlinks` holds the ids while `follow` reads the event a key names.
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"

import { DraftEventChain } from "../DraftEventChain.js"
import { EventStore } from "../EventStore.js"
import { Memory } from "../memory.js"
import { SyncInbox } from "../SyncPorts.js"
import { BOOK, libraryRegistry, MARY } from "./libraryFixture.js"
import * as Evolution from "./registryEvolutionFixtures.js"

const BOOK2 = { title: "The Death and Life of Great American Cities", isbn: "978-0679741954" }

describe("#367: backlinks on the read side", () => {
	it.effect.fails("#367: a read event names its backlinks under backlinks", () =>
		Effect.gen(function* () {
			const store = yield* EventStore
			const { ids } = yield* store.append(
				DraftEventChain.create(libraryRegistry)
					.add("book", { tag: "BookAdded", payload: BOOK, backlinks: {} })
					.add("member", { tag: "MemberRegistered", payload: MARY, backlinks: {} })
					.add("loan", (c) => ({ tag: "BookLoaned", payload: {}, backlinks: { book: c.refs.book, member: c.refs.member } }))
					.add("returned", (c) => ({ tag: "BookReturned", payload: {}, backlinks: { loan: c.refs.loan } }))
			)
			const loan = yield* store.getById(ids.loan, "BookLoaned")
			// @ts-expect-error #367: not built yet
			expect(loan.backlinks).toEqual({ book: ids.book, member: ids.member })
			expect(Object.hasOwn(loan, "parents")).toBe(false)
			const returned = yield* store.getById(ids.returned, "BookReturned")
			// @ts-expect-error #367: not built yet
			expect(returned.backlinks).toEqual({ loan: ids.loan })
			expect(Object.hasOwn(returned, "parents")).toBe(false)

			// Second set: an event stored before `addBacklink` added its key reads the key its migrate derived.
			const trip = yield* Effect.gen(function* () {
				const evolved = yield* Evolution.seed
				return yield* evolved.getById(Evolution.oldTrip.id)
			}).pipe(Effect.provide(Memory.layer(Evolution.registry)))
			// @ts-expect-error #367: not built yet
			expect(trip.backlinks.network).toBe(Evolution.network.id)
			// @ts-expect-error #367: not built yet
			expect(trip.backlinks.route).toBe(Evolution.route.id)
			expect(Object.hasOwn(trip, "parents")).toBe(false)
		}).pipe(Effect.provide(Memory.layer(libraryRegistry)))
	)

	it.effect.fails("#367: a backlink migration reads its event's backlinks and follows them with follow", () =>
		Effect.gen(function* () {
			// BookReturned gains `book`, derived by following the return's loan and reading the loan's backlink.
			const evolved = libraryRegistry.addBacklink("BookReturned", {
				key: "book",
				target: "BookAdded",
				required: true,
				// @ts-expect-error #367: not built yet
				migrate: (returned) => returned.follow.loan.pipe(Effect.map((loan) => loan.backlinks.book)),
			})
			// Events as a build before the key stored them: a return names its loan alone.
			const book = Evolution.stored("BookAdded", BOOK, {})
			const book2 = Evolution.stored("BookAdded", BOOK2, {})
			const member = Evolution.stored("MemberRegistered", MARY, {})
			const loan = Evolution.stored("BookLoaned", {}, { book: book.id, member: member.id })
			const loan2 = Evolution.stored("BookLoaned", {}, { book: book2.id, member: member.id })
			const returned = Evolution.stored("BookReturned", {}, { loan: loan.id })
			const returned2 = Evolution.stored("BookReturned", {}, { loan: loan2.id })

			const read = yield* Effect.gen(function* () {
				const store = yield* EventStore
				const inbox = yield* SyncInbox
				yield* Effect.forEach([book, book2, member, loan, loan2, returned, returned2], (event) => inbox.insertReplicatedEvent(event), {
					discard: true,
				})
				return {
					first: yield* store.getById(returned.id, "BookReturned"),
					second: yield* store.getById(returned2.id, "BookReturned"),
				}
			}).pipe(Effect.provide(Memory.layer(evolved)))

			// @ts-expect-error #367: not built yet
			expect(read.first.backlinks).toEqual({ loan: loan.id, book: book.id })
			// Second set: a loan of a second book, returned the same way, reads that book.
			// @ts-expect-error #367: not built yet
			expect(read.second.backlinks).toEqual({ loan: loan2.id, book: book2.id })
		})
	)
})
