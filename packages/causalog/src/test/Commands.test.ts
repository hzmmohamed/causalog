/**
 * `Commands.run(command, input)` (AE08): succeeds with what the command
 * appended (`ids` by the chain's names, `all` in chain order, `appended` what
 * this call stored) and fails with its refusal, typed.
 */
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Schema as S } from "effect"
import { TestClock } from "effect/testing"

import * as Actor from "../Actor.js"
import * as Commands from "../Commands.js"
import type { CommandDomainError, CommandInfrastructureError } from "../CommandBuilder.js"
import { DraftEventChain } from "../DraftEventChain.js"
import { EventStore } from "../EventStore.js"
import type { EventId } from "../GraphNode.js"
import { Memory } from "../memory.js"
import * as Model from "../Model.js"
import * as Requirement from "../Requirement.js"
import { BOOK, libraryRegistry, MARY } from "./libraryFixture.js"

const { Command, Query, Filter, Id, Requirement: Requirements } = Model.kit(libraryRegistry)

const Loans = Query.make("Loans", {
	description: "A book's loans.",
	params: { book: Id("BookAdded") },
	sources: ({ book }) => Filter.tag("BookLoaned").tracesTo(book, { via: "book" }),
	fold: (f) => f.count(),
})

const NotOnLoan = Requirements.make("NotOnLoan", {
	over: Loans,
	holds: (loans) => loans === 0,
	otherwise: Requirement.refuse("BookOnLoan", "The book is on loan."),
})

const LoanBook = Command.make("LoanBook", {
	description: "Loans a book to a member; refused if it is on loan.",
	offline: false,
	input: { book: Id.existing("BookAdded"), member: Id.existing("MemberRegistered") },
	requires: (input) => [NotOnLoan.for({ book: input.book })],
	emits: ["BookLoaned"],
	handle: (input, chain) =>
		chain.add("loan", { tag: "BookLoaned", payload: {}, backlinks: { book: input.book, member: input.member } }),
})

const AddBook = Command.make("AddBook", {
	description: "Adds a book, with the member who brought it.",
	offline: true,
	input: { title: S.String, member: S.String },
	emits: ["BookAdded", "MemberRegistered"],
	handle: (input, chain) =>
		chain
			.add("book", { tag: "BookAdded", payload: { ...BOOK, title: input.title }, backlinks: {} })
			.add("member", { tag: "MemberRegistered", payload: { ...MARY, name: input.member }, backlinks: {} }),
})

/** A book and a member. */
const seed = Effect.gen(function* () {
	const store = yield* EventStore
	const { ids } = yield* store.append(
		DraftEventChain.make(libraryRegistry)
			.add("book", { tag: "BookAdded", payload: BOOK, backlinks: {} })
			.add("mary", { tag: "MemberRegistered", payload: MARY, backlinks: {} })
	)
	return ids
})

describe("Commands.run (AE08)", () => {
	it.effect("succeeds with ids by name, all in chain order and appended", () =>
		Effect.gen(function* () {
			const first = yield* Commands.run(AddBook, { title: "Metis", member: "Mary" })
			const book: EventId<"BookAdded"> = first.ids.book
			const member: EventId<"MemberRegistered"> = first.ids.member
			expect(first.all).toEqual([book, member])
			expect(first.appended).toEqual([book, member])
			expect(first.reply).toBeUndefined()

			// The same chain again converges: the same ids, nothing stored.
			const again = yield* Commands.run(AddBook, { title: "Metis", member: "Mary" })
			expect(again.ids).toEqual(first.ids)
			expect(again.all).toEqual(first.all)
			expect(again.appended).toEqual([])
			expect(again.position).toBe(first.position)
		}).pipe(Actor.provide(Actor.test()), Effect.provide(Memory.layer(libraryRegistry)))
	)

	it.effect("fails with the refusal, typed", () =>
		Effect.gen(function* () {
			const { book, mary } = yield* seed
			const { ids } = yield* Commands.run(LoanBook, { book, member: mary })
			expect(Object.keys(ids)).toEqual(["loan"])

			const refused = yield* Effect.flip(Commands.run(LoanBook, { book, member: mary }))
			const typed: CommandDomainError | CommandInfrastructureError = refused
			expect(typed).toMatchObject({ _tag: "BookOnLoan", requirement: "NotOnLoan", others: [] })
			// Typed by the command's refusals: caught by its name.
			const caught = yield* Effect.catchTag(Commands.run(LoanBook, { book, member: mary }), "BookOnLoan", (error) =>
				Effect.succeed(error.requirement)
			)
			expect(caught).toBe("NotOnLoan")
		}).pipe(Actor.provide(Actor.test()), Effect.provide(Memory.layer(libraryRegistry)))
	)

	it.effect("fails with an input that does not decode", () =>
		Effect.gen(function* () {
			const { mary } = yield* seed
			// @ts-expect-error a member's id is not a book's: the decoded input types each id by its tag (CM-3)
			const refused = yield* Effect.flip(Commands.run(LoanBook, { book: mary, member: mary }))
			expect(refused._tag).toBe("InputInvalid")
		}).pipe(Actor.provide(Actor.test()), Effect.provide(Memory.layer(libraryRegistry)))
	)
})

/** Who joins: a member, by name (a handler that reads the actor). */
class Member extends Actor.Service<Member>()("Member", { app: S.Struct({ name: S.String }) }) {}

const Join = Command.make("Join", {
	description: "Registers the member running it.",
	offline: true,
	input: {},
	emits: ["MemberRegistered"],
	handle: (_input, chain) =>
		Effect.map(Effect.service(Member), (actor) =>
			chain.add("member", {
				tag: "MemberRegistered",
				payload: { name: actor.kind === "PERSON" ? actor.app.name : actor.kind },
				backlinks: {},
			})
		),
})

/** A book, its member and a loan of it, the loan's backlinks to the two before it. */
const Shelve = Command.make("Shelve", {
	description: "Adds a book and its member, and loans it to them.",
	offline: true,
	input: { title: S.String, isbn: S.String, member: S.String },
	emits: ["BookAdded", "MemberRegistered", "BookLoaned"],
	handle: (input, chain) =>
		chain
			.add("book", { tag: "BookAdded", payload: { title: input.title, isbn: input.isbn }, backlinks: {} })
			.add("member", { tag: "MemberRegistered", payload: { name: input.member }, backlinks: {} })
			.add("loan", (ctx) => ({
				tag: "BookLoaned",
				payload: {},
				backlinks: { book: ctx.refs.book, member: ctx.refs.member },
			})),
})

/** Counts a book's loans, reading them; appends a note that does not depend on them. */
const Count = Command.make("Count", {
	description: "Registers a counter after reading a book's loans.",
	offline: true,
	input: { book: Id.existing("BookAdded") },
	reads: (input) => ({ loans: Filter.tag("BookLoaned").tracesTo(input.book, { via: "book" }) }),
	emits: ["MemberRegistered"],
	reply: S.Struct({ copies: S.BigIntFromString, since: S.DateFromString }),
	handle: (_input, chain) => ({
		chain: chain.add("counter", { tag: "MemberRegistered", payload: { name: "Counter" }, backlinks: {} }),
		reply: { copies: 3n, since: new Date("2026-12-17T00:00:00.000Z") },
	}),
})

/** Registers a member, stamping the event with the time the handler runs (or the input's). */
const Stamp = Command.make("Stamp", {
	description: "Registers a member at a time.",
	offline: true,
	input: { name: S.String, at: S.optional(S.String) },
	emits: ["MemberRegistered"],
	handle: (input, chain) =>
		Effect.map(DateTime.now, (now) =>
			chain.add("member", {
				tag: "MemberRegistered",
				payload: { name: input.name },
				backlinks: {},
				occurredAt: input.at === undefined ? now : DateTime.makeUnsafe(input.at),
			})
		),
})

/**
 * The events `all` names, as a plan describes them: by their chain name,
 * payload, and backlinks (an id of the same chain as `{ ref }`).
 */
const storedAsPlanned = (ids: Readonly<Record<string, string>>, all: ReadonlyArray<string>) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		const nameOf = new Map(Object.entries(ids).map(([name, id]) => [id, name]))
		return yield* Effect.forEach(all, (id) =>
			Effect.map(store.getById(id as EventId<"BookAdded">), (event) => ({
				name: nameOf.get(id) ?? null,
				tag: event.tag,
				payload: event.payload,
				backlinks: Object.fromEntries(
					Object.entries(event.backlinks as Readonly<Record<string, string | undefined>>).flatMap(([key, parent]) =>
						parent === undefined ? [] : [[key, nameOf.has(parent) ? { ref: nameOf.get(parent) } : parent]]
					)
				),
			}))
		)
	})

describe("Commands.plan", () => {
	it.effect("answers what a run would append and appends nothing; runPlan then appends exactly that", () =>
		Effect.gen(function* () {
			const store = yield* EventStore
			const { book, mary } = yield* seed
			const loans = store.count(Filter.tag("BookLoaned"))
			expect(yield* loans).toBe(0)

			const planned = yield* Commands.plan(LoanBook, { book, member: mary })
			expect(planned.events).toEqual([
				{ name: "loan", tag: "BookLoaned", payload: {}, backlinks: { book, member: mary } },
			])
			expect(planned.requirements).toEqual(["NotOnLoan"])
			expect(planned.at).toBeDefined()
			expect(yield* loans).toBe(0)

			const ran = yield* Commands.runPlan(LoanBook, { book, member: mary }, planned)
			expect(yield* storedAsPlanned(ran.ids, ran.all)).toEqual(planned.events)
			expect(ran.appended).toEqual(ran.all)
			expect(yield* loans).toBe(1)
		}).pipe(Actor.provide(Actor.test()), Effect.provide(Memory.layer(libraryRegistry)))
	)

	it.effect("names an earlier event of the plan as { ref }, and runPlan appends the chain it describes", () =>
		Effect.gen(function* () {
			const input = { title: "Metis", isbn: "978-0300070163", member: "Ada" }
			const planned = yield* Commands.plan(Shelve, input)
			expect(planned.events).toEqual([
				{ name: "book", tag: "BookAdded", payload: { title: "Metis", isbn: "978-0300070163" }, backlinks: {} },
				{ name: "member", tag: "MemberRegistered", payload: { name: "Ada" }, backlinks: {} },
				{ name: "loan", tag: "BookLoaned", payload: {}, backlinks: { book: { ref: "book" }, member: { ref: "member" } } },
			])
			// It reads nothing, so it has no position.
			expect(planned.at).toBeUndefined()
			const ran = yield* Commands.runPlan(Shelve, input, planned)
			expect(yield* storedAsPlanned(ran.ids, ran.all)).toEqual(planned.events)
		}).pipe(Actor.provide(Actor.test()), Effect.provide(Memory.layer(libraryRegistry)))
	)

	it.effect("encodes the reply with the command's reply schema", () =>
		Effect.gen(function* () {
			const { book } = yield* seed
			const planned = yield* Commands.plan(Count, { book })
			expect(planned.reply).toEqual({ copies: "3", since: "2026-12-17T00:00:00.000Z" })
		}).pipe(Actor.provide(Actor.test()), Effect.provide(Memory.layer(libraryRegistry)))
	)

	it.effect("refuses as a run refuses", () =>
		Effect.gen(function* () {
			const { book, mary } = yield* seed
			yield* Commands.run(LoanBook, { book, member: mary })
			const refused = yield* Effect.flip(Commands.plan(LoanBook, { book, member: mary }))
			expect(refused).toMatchObject({ _tag: "BookOnLoan", requirement: "NotOnLoan" })
			// @ts-expect-error a member's id is not a book's (CM-3)
			expect((yield* Effect.flip(Commands.plan(LoanBook, { book: mary, member: mary })))._tag).toBe("InputInvalid")
		}).pipe(Actor.provide(Actor.test()), Effect.provide(Memory.layer(libraryRegistry)))
	)
})

describe("Commands.runPlan (DR-80)", () => {
	it.effect("refuses a plan another actor would draft differently, and appends nothing", () =>
		Effect.gen(function* () {
			const store = yield* EventStore
			const members = store.count(Filter.tag("MemberRegistered"))
			const planned = yield* Commands.plan(Join, {}).pipe(Actor.provide(Actor.test({ app: { name: "nobody" } })))
			expect(planned.events).toEqual([
				{ name: "member", tag: "MemberRegistered", payload: { name: "nobody" }, backlinks: {} },
			])
			const refused = yield* Effect.flip(
				Commands.runPlan(Join, {}, planned).pipe(Actor.provide(Actor.test({ app: { name: "Ada" } })))
			)
			expect(refused).toBeInstanceOf(Commands.PlanChanged)
			expect(refused).toMatchObject({ _tag: "PlanChanged", command: "Join", reason: "events" })
			expect(yield* members).toBe(0)

			// As the actor who planned it, it appends.
			yield* Commands.runPlan(Join, {}, planned).pipe(Actor.provide(Actor.test({ app: { name: "nobody" } })))
			expect(yield* members).toBe(1)
		}).pipe(Effect.provide(Memory.layer(libraryRegistry)))
	)

	it.effect("appends against the plan's position: an event its reads match stored since refuses it", () =>
		Effect.gen(function* () {
			const store = yield* EventStore
			const { book, mary } = yield* seed
			const counters = store.count(Filter.tag("MemberRegistered"))
			const before = yield* counters
			const planned = yield* Commands.plan(Count, { book })
			// The draft does not depend on the loans, but the plan read them.
			yield* Commands.run(LoanBook, { book, member: mary })
			const refused = yield* Effect.flip(Commands.runPlan(Count, { book }, planned))
			expect(refused).toMatchObject({ _tag: "PlanChanged", command: "Count", reason: "moved" })
			expect(yield* counters).toBe(before)

			// Planned again, it appends.
			yield* Commands.runPlan(Count, { book }, yield* Commands.plan(Count, { book }))
			expect(yield* counters).toBe(before + 1)
		}).pipe(Actor.provide(Actor.test()), Effect.provide(Memory.layer(libraryRegistry)))
	)

	it.effect("a handler-set occurredAt is in the plan; a re-run that sets another refuses (planned at 0, confirmed at 60 s)", () =>
		Effect.gen(function* () {
			const store = yield* EventStore
			const members = store.count(Filter.tag("MemberRegistered"))
			const planned = yield* Commands.plan(Stamp, { name: "Ada" })
			expect(planned.events).toEqual([
				{
					name: "member",
					tag: "MemberRegistered",
					payload: { name: "Ada" },
					backlinks: {},
					occurredAt: "1970-01-01T00:00:00.000Z",
				},
			])
			yield* TestClock.adjust("60 seconds")
			const refused = yield* Effect.flip(Commands.runPlan(Stamp, { name: "Ada" }, planned))
			expect(refused).toMatchObject({ _tag: "PlanChanged", command: "Stamp", reason: "events" })
			expect(yield* members).toBe(0)

			// A time the input fixes is the same at confirm: appended, stamped as planned.
			const at = "2026-12-17T09:00:00.000Z"
			const fixed = yield* Commands.plan(Stamp, { name: "Ada", at })
			yield* TestClock.adjust("60 seconds")
			const ran = yield* Commands.runPlan(Stamp, { name: "Ada", at }, fixed)
			const stored = yield* store.getById(ran.ids.member)
			expect(DateTime.formatIso(stored.occurredAt)).toBe(at)
			expect(fixed.events[0]?.occurredAt).toBe(at)
		}).pipe(Actor.provide(Actor.test()), Effect.provide(Memory.layer(libraryRegistry)))
	)

	it.effect("refuses a plan made on another store (its position is not this store's) as moved", () =>
		Effect.gen(function* () {
			// Planned on one store...
			const { book, planned } = yield* Effect.gen(function* () {
				const { book } = yield* seed
				return { book, planned: yield* Commands.plan(Count, { book }) }
			}).pipe(Effect.provide(Memory.layer(libraryRegistry)))
			// ...and run on another holding the same book.
			const store = yield* EventStore
			yield* seed
			const before = yield* store.count(Filter.tag("MemberRegistered"))
			const refused = yield* Effect.flip(Commands.runPlan(Count, { book }, planned))
			expect(refused).toMatchObject({ _tag: "PlanChanged", command: "Count", reason: "moved" })
			expect(yield* store.count(Filter.tag("MemberRegistered"))).toBe(before)
		}).pipe(Actor.provide(Actor.test()), Effect.provide(Memory.layer(libraryRegistry)))
	)

	it.effect("refuses as a run refuses when a requirement no longer holds", () =>
		Effect.gen(function* () {
			const { book, mary } = yield* seed
			const planned = yield* Commands.plan(LoanBook, { book, member: mary })
			yield* Commands.run(LoanBook, { book, member: mary })
			const refused = yield* Effect.flip(Commands.runPlan(LoanBook, { book, member: mary }, planned))
			expect(refused).toMatchObject({ _tag: "BookOnLoan", requirement: "NotOnLoan" })
		}).pipe(Actor.provide(Actor.test()), Effect.provide(Memory.layer(libraryRegistry)))
	)
})
