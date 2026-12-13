/**
 * The rewrite law (RW02, first half) on the library fixture: every member's
 * name changes, so every member, loan and return gets a new id. Queries that
 * do not read names verify on the copy; one that does is caught.
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import * as fc from "fast-check"

import { Model, Rewrite } from "causalog"
import { libraryRegistry } from "../libraryRegistry.js"
import { LoanStatus, MemberCount, OpenLoans } from "../test/libraryModel.js"
import * as History from "./History.js"
import * as RewriteLaw from "./Rewrite.js"

const { Query, Filter } = Model.kit(libraryRegistry)

/** Every member's name, sorted: reads the field the transform changes. */
const MemberNames = Query.make("MemberNames", {
	description: "Every member's name.",
	params: {},
	sources: () => Filter.tag("MemberRegistered"),
	fold: (f) => f.reduce<ReadonlyArray<string>>([], (names, event) => [...names, event.payload.name].sort()),
})

/** Changes one field: every member's name gains a mark. */
const markNames = Rewrite.transform("MarkMemberNames", {
	registry: libraryRegistry,
	tags: ["MemberRegistered"],
	map: (event) => ({ payload: { name: `${event.payload.name}!` } }),
})

const idsOf = (tag: string) => (events: ReadonlyArray<RewriteLaw.HeldEvent>) =>
	events.filter((event) => event.tag === tag).map((event) => event.id)

const options: RewriteLaw.LawOptions = {
	registry: libraryRegistry,
	transform: markNames,
	holds: [
		RewriteLaw.query(MemberCount, () => [{}]),
		RewriteLaw.query(OpenLoans, (events) => idsOf("BookAdded")(events).map((book) => ({ book }) as never)),
		RewriteLaw.query(LoanStatus, (events) => idsOf("BookLoaned")(events).map((loan) => ({ loan }) as never)),
	],
	detects: RewriteLaw.query(MemberNames, () => [{}]),
	history: { maxEvents: 20 },
}

describe("the rewrite law (RW02)", () => {
	it("holds over generated library histories, and catches the query that reads the changed field", () => {
		fc.assert(RewriteLaw.property(options), { numRuns: 100, seed: 120 })
	})

	it("generates histories the transform changes, so the detecting half is exercised", () => {
		const plans = fc.sample(History.accepted(libraryRegistry, options.history).arbitrary, { numRuns: 50, seed: 120 })
		const outcomes = plans.map((plan) => Effect.runSync(Effect.scoped(RewriteLaw.check(options, plan))))
		expect(outcomes.every((outcome) => outcome._tag === "Held")).toBe(true)
		expect(outcomes.filter((outcome) => outcome._tag === "Held" && outcome.changed > 0).length).toBeGreaterThan(10)
	})

	it.effect("rewrites members and their descendants on a fixed history", () =>
		Effect.scoped(
			Effect.gen(function* () {
				// A member, a book, a loan of it and its return: plan indices 0–3.
				const plan: History.HistoryPlan = {
					events: [
						{ tag: "MemberRegistered", parents: {}, payloadSeed: 1, time: 0 },
						{ tag: "BookAdded", parents: {}, payloadSeed: 2, time: 0 },
						{ tag: "BookLoaned", parents: { member: 0, book: 1 }, payloadSeed: 3, time: 1 },
						{ tag: "BookReturned", parents: { loan: 2 }, payloadSeed: 4, time: 2 },
					],
				}
				const outcome = yield* RewriteLaw.check(options, plan)
				// The member changed; it, the loan and the return have new ids; the book does not.
				expect(outcome).toEqual({ _tag: "Held", changed: 1, aliases: 3, runs: 3 })
			})
		))

	it.effect("is broken when a query that reads the field is listed among those that hold", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const plan: History.HistoryPlan = {
					events: [{ tag: "MemberRegistered", parents: {}, payloadSeed: 1, time: 0 }],
				}
				const outcome = yield* RewriteLaw.check({ ...options, holds: [options.detects] }, plan)
				expect(outcome._tag).toBe("Broken")
			})
		))
})
