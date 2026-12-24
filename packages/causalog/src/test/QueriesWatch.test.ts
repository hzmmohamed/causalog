/**
 * Live answers (U03, `docs/architecture/queries.md` §3–4): `Queries.watch`
 * emits the answer at the head, then a re-folded answer each time the store
 * delivers an event the sources match, never two equal answers in a row;
 * `after` is read-your-writes and `from` resumes from a held frontier.
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect, Queue, Stream } from "effect"
import { TestClock } from "effect/testing"

import { DraftEventChain } from "../DraftEventChain.js"
import { EventStore } from "../EventStore.js"
import { Memory } from "../memory.js"
import * as Model from "../Model.js"
import * as Queries from "../Queries.js"
import { BOOK, libraryRegistry, MARY } from "./libraryFixture.js"

import type { EventIdBrand } from "../GraphNode.js"

const { Query, Filter, Id } = Model.kit(libraryRegistry)

type BookId = EventIdBrand<"BookAdded">
type MemberId = EventIdBrand<"MemberRegistered">
type LoanId = EventIdBrand<"BookLoaned">

/** A book's loans that have not been returned. */
const OpenLoans = Query.make("OpenLoans", {
	description: "A book's loans that have not been returned.",
	params: { book: Id("BookAdded") },
	sources: ({ book }) => Filter.tag(["BookLoaned", "BookReturned"]).tracesTo(book, { anyRole: "BookAdded" }),
	fold: (f) =>
		f.reduce<ReadonlyArray<LoanId>>([], (open, event) =>
			event.tag === "BookLoaned" ? [...open, event.id] : open.filter((loan) => loan !== event.backlinks.loan)
		),
})

/** Whether any loan of a book was returned: a loan matches the sources and leaves it as it was. */
const EverReturned = Query.make("EverReturned", {
	description: "Whether any loan of a book was returned.",
	params: { book: Id("BookAdded") },
	sources: ({ book }) => Filter.tag(["BookLoaned", "BookReturned"]).tracesTo(book, { anyRole: "BookAdded" }),
	fold: (f) => f.reduce<boolean>(false, (returned, event) => returned || event.tag === "BookReturned"),
})

const chain = () => DraftEventChain.create(libraryRegistry)

const seed = Effect.gen(function* () {
	const store = yield* EventStore
	const { ids } = yield* store.append(
		chain()
			.add("book", { tag: "BookAdded", payload: BOOK, backlinks: {} })
			.add("mary", { tag: "MemberRegistered", payload: MARY, backlinks: {} })
			.add("tom", { tag: "MemberRegistered", payload: { name: "Tom" }, backlinks: {} })
	)
	return ids as { book: BookId; mary: MemberId; tom: MemberId }
})

const loan = (book: BookId, member: MemberId) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		const { ids, position } = yield* store.append(
			chain().add("loan", { tag: "BookLoaned", payload: {}, backlinks: { book, member } })
		)
		return { loan: ids.loan as LoanId, position }
	})

const giveBack = (loanId: LoanId) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		return yield* store.append(chain().add("return", { tag: "BookReturned", payload: {}, backlinks: { loan: loanId } }))
	})

const register = (name: string) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		return yield* store.append(chain().add("member", { tag: "MemberRegistered", payload: { name }, backlinks: {} }))
	})

const head = Effect.gen(function* () {
	const store = yield* EventStore
	return (yield* store.captureContext({})).at
})

describe("Queries.watch (U03)", () => {
	it.effect("emits the answer at the head, then again after a matching append, not after an unrelated one", () =>
		Effect.gen(function* () {
			const { book, mary } = yield* seed
			const answers = yield* Stream.toQueue(Queries.watch(OpenLoans, { book }), { capacity: "unbounded" })
			const first = yield* Queue.take(answers)
			expect(first).toEqual({ value: [], frontier: yield* head })

			yield* register("Ann")
			const loaned = yield* loan(book, mary)
			// The unrelated append emitted nothing: the next answer is the loan's.
			const second = yield* Queue.take(answers)
			expect(second).toEqual({ value: [loaned.loan], frontier: loaned.position })
			expect(second).toEqual(yield* Queries.run(OpenLoans, { book }))
		}).pipe(Effect.scoped, Effect.provide(Memory.layer(libraryRegistry)))
	)

	it.effect("never emits two equal answers in a row: a matching append that changes nothing emits nothing", () =>
		Effect.gen(function* () {
			const { book, mary } = yield* seed
			const answers = yield* Stream.toQueue(Queries.watch(EverReturned, { book }), { capacity: "unbounded" })
			expect((yield* Queue.take(answers)).value).toBe(false)

			const marys = yield* loan(book, mary)
			yield* TestClock.adjust("1 second")
			const returned = yield* giveBack(marys.loan)
			// The loan matched the sources but left the answer `false`: the next answer is the return's.
			expect(yield* Queue.take(answers)).toEqual({ value: true, frontier: returned.position })
		}).pipe(Effect.scoped, Effect.provide(Memory.layer(libraryRegistry)))
	)

	it.effect("after a commit token: the first answer includes the write", () =>
		Effect.gen(function* () {
			const { book, mary } = yield* seed
			const loaned = yield* loan(book, mary)
			const [first] = yield* Queries.watch(OpenLoans, { book }, { after: { position: loaned.position } }).pipe(
				Stream.take(1),
				Stream.runCollect
			)
			expect(first!.value).toEqual([loaned.loan])
		}).pipe(Effect.provide(Memory.layer(libraryRegistry)))
	)

	it.effect("from a held frontier: waits while nothing matched since, answers at once when something did", () =>
		Effect.gen(function* () {
			const { book, mary, tom } = yield* seed
			const [held] = yield* Queries.watch(OpenLoans, { book }).pipe(Stream.take(1), Stream.runCollect)

			yield* register("Ann")
			const resumed = yield* Stream.toQueue(Queries.watch(OpenLoans, { book }, { from: held!.frontier }), {
				capacity: "unbounded",
			})
			const marys = yield* loan(book, mary)
			// Nothing matched between `held` and the resume: the first answer is the loan's.
			expect(yield* Queue.take(resumed)).toEqual({ value: [marys.loan], frontier: marys.position })

			yield* TestClock.adjust("1 second")
			const toms = yield* loan(book, tom)
			const [caughtUp] = yield* Queries.watch(OpenLoans, { book }, { from: marys.position }).pipe(
				Stream.take(1),
				Stream.runCollect
			)
			expect(caughtUp).toEqual({ value: [marys.loan, toms.loan], frontier: toms.position })
		}).pipe(Effect.scoped, Effect.provide(Memory.layer(libraryRegistry)))
	)
})
