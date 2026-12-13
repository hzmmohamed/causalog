/**
 * A command as one definition object (AE05): `Command.make(name, { … })`
 * builds the same definition the pipeline runs. The requirements `requires`
 * lists are read once, with a stand-in input, and a run whose list differs
 * is refused (DR-69); `Id.existing` decodes only an id the store holds.
 */
import { describe, expect, it } from "@effect/vitest"
import { Cause, Effect, Exit, Option, Schema as S, SchemaAST, Stream } from "effect"

import { DraftEventChain } from "../DraftEventChain.js"
import { EventStore } from "../EventStore.js"
import { Memory } from "../memory.js"
import * as Model from "../Model.js"
import * as Requirement from "../Requirement.js"
import { BOOK, libraryRegistry, MARY } from "./libraryFixture.js"

import type { EventIdBrand } from "../GraphNode.js"

const { Command, Query, Filter, Id, Requirement: Requirements } = Model.kit(libraryRegistry)

const Loans = Query.make("Loans", {
	description: "A book's loans.",
	params: { book: Id("BookAdded") },
	sources: ({ book }) => Filter.tag("BookLoaned").tracesTo(book, { via: "book" }),
	fold: (f) => f.count(),
})

const MembersLoans = Query.make("MembersLoans", {
	description: "A member's loans.",
	params: { member: Id("MemberRegistered") },
	sources: ({ member }) => Filter.tag("BookLoaned").tracesTo(member, { via: "member" }),
	fold: (f) => f.count(),
})

const NotOnLoan = Requirements.make("NotOnLoan", {
	over: Loans,
	holds: (loans) => loans === 0,
	otherwise: Requirement.refuse("BookOnLoan", "The book is on loan."),
})

const NoLoansYet = Requirements.make("NoLoansYet", {
	over: MembersLoans,
	holds: (loans) => loans === 0,
	otherwise: Requirement.refuse("MemberHasALoan", "The member has a loan."),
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

/** A book and a member. */
const seed = Effect.gen(function* () {
	const store = yield* EventStore
	const { ids } = yield* store.append(
		DraftEventChain.create(libraryRegistry)
			.add("book", { tag: "BookAdded", payload: BOOK, backlinks: {} })
			.add("mary", { tag: "MemberRegistered", payload: MARY, backlinks: {} })
	)
	return ids
})

describe("Command.make(name, { … }) (AE05)", () => {
	it("builds today's definition: the name, the offline flag, the description on the input, the refusals", () => {
		expect(LoanBook.name).toBe("LoanBook")
		expect(LoanBook.metadata.offline).toBe(false)
		expect(LoanBook.emits).toEqual(["BookLoaned"])
		expect(SchemaAST.resolveDescription(LoanBook.inputSchema.ast)).toBe("Loans a book to a member; refused if it is on loan.")
		expect(LoanBook.requirementErrors).toEqual([
			{ errorTypeName: "BookOnLoan", defaultMessage: "The book is on loan." },
		])
	})

	it.effect("runs the pipeline: appends, then refuses under the requirement's name", () =>
		Effect.gen(function* () {
			const { book, mary } = yield* seed
			const first = yield* LoanBook.execute({ book, member: mary })
			expect(first._tag).toBe("Success")
			const second = yield* LoanBook.execute({ book, member: mary })
			expect(second._tag === "Failure" ? second.failure : undefined).toMatchObject({
				_tag: "RequirementFailed",
				requirementName: "NotOnLoan",
				errorTypeName: "BookOnLoan",
			})
		}).pipe(Effect.provide(Memory.layer(libraryRegistry)))
	)

	it.effect("Id.existing decodes only an id of an event of that tag the store holds", () =>
		Effect.gen(function* () {
			const { book, mary } = yield* seed
			const wrongTag = yield* LoanBook.execute({ book: mary, member: mary })
			expect(wrongTag._tag === "Failure" ? wrongTag.failure._tag : wrongTag._tag).toBe("SchemaError")
			const missing = yield* LoanBook.execute({ book, member: "bafyreinotanevent" })
			expect(missing._tag === "Failure" ? missing.failure._tag : missing._tag).toBe("SchemaError")
		}).pipe(Effect.provide(Memory.layer(libraryRegistry)))
	)

	it.effect("refuses at run time a requires list that differs from the one read at definition (DR-69)", () =>
		Effect.gen(function* () {
			const { book, mary } = yield* seed
			const Branching = Command.make("Branching", {
				description: "Lists another requirement for some inputs: not allowed.",
				offline: false,
				input: { book: Id.existing("BookAdded"), member: Id.existing("MemberRegistered"), strict: S.Boolean },
				requires: (input) =>
					input.strict === true
						? [NoLoansYet.for({ member: input.member })]
						: [NotOnLoan.for({ book: input.book })],
				emits: ["BookLoaned"],
				handle: (input, chain) =>
					chain.add("loan", { tag: "BookLoaned", payload: {}, backlinks: { book: input.book, member: input.member } }),
			})
			// The stand-in input is not `true`: the list read at definition is NotOnLoan's.
			expect(Branching.requirementErrors.map((error) => error.errorTypeName)).toEqual(["BookOnLoan"])
			const same = yield* Branching.execute({ book, member: mary, strict: false })
			expect(same._tag).toBe("Success")
			const other = yield* Effect.exit(Branching.execute({ book, member: mary, strict: true }))
			expect(Exit.isFailure(other)).toBe(true)
			const defect = Exit.isFailure(other) ? Cause.squash(other.cause) : undefined
			expect(Exit.isFailure(other) && Cause.hasDies(other.cause)).toBe(true)
			expect(String(defect)).toContain(`Command "Branching": requires returned [NoLoansYet]`)
		}).pipe(Effect.provide(Memory.layer(libraryRegistry)))
	)

	it("refuses at definition a requirement listed twice", () => {
		expect(() =>
			Command.make("Twice", {
				description: "Lists one requirement twice.",
				offline: false,
				input: { book: Id.existing("BookAdded"), other: Id.existing("BookAdded") },
				// @ts-expect-error -- a requirement listed twice does not compile (`answers` would be ambiguous)
				requires: (input) => [NotOnLoan.for({ book: input.book }), NotOnLoan.for({ book: input.other })],
				emits: [],
				handle: (_input, chain) => chain,
			})
		).toThrow(`Command "Twice": requires lists NotOnLoan more than once`)
	})

	it.effect("gives handle its reads and returns its reply", () =>
		Effect.gen(function* () {
			const { book, mary } = yield* seed
			yield* LoanBook.execute({ book, member: mary })
			const ReturnLoan = Command.make("ReturnLoan", {
				description: "Returns a book's loan, replying with the loan's id.",
				offline: true,
				input: { book: Id.existing("BookAdded") },
				reads: (input) => ({ loans: Filter.tag("BookLoaned").tracesTo(input.book, { via: "book" }) }),
				emits: ["BookReturned"],
				reply: S.Struct({ loan: S.String }),
				handle: (_input, chain, { reads }) =>
					Effect.map(Stream.runHead(reads.loans), (loan) => ({
						chain: chain.add("return", {
							tag: "BookReturned",
							payload: {},
							backlinks: { loan: Option.getOrThrow(loan).id },
						}),
						reply: { loan: Option.getOrThrow(loan).id },
					})),
			})
			const returned = yield* ReturnLoan.execute({ book })
			expect(returned._tag).toBe("Success")
			const success = returned._tag === "Success" ? returned.success : undefined
			expect(success?.reply.loan).toBeDefined()
			expect(success?.reply.loan).not.toBe(success?.ids.return)
		}).pipe(Effect.provide(Memory.layer(libraryRegistry)))
	)

	it.effect("advisory: a read or a requirement named there is left out of the conflict check", () =>
		Effect.gen(function* () {
			const { book } = yield* seed
			const store = yield* EventStore
			// Whether each append was checked against the captured context.
			const checked: Array<boolean> = []
			const spy = {
				...store,
				append: ((chain: never, options?: { readonly validatedAgainst?: unknown }) => {
					checked.push(options?.validatedAgainst !== undefined)
					return store.append(chain, options as never)
				}) as typeof store.append,
			}
			const input = { book: Id.existing("BookAdded"), isbn: S.String }
			const reads = (input: { readonly book: EventIdBrand<"BookAdded"> }) => ({
				loans: Filter.tag("BookLoaned").tracesTo(input.book, { via: "book" }),
			})
			const handle = (input: { readonly isbn: string }, chain: DraftEventChain<typeof libraryRegistry, {}, {}>) =>
				chain.add("book", { tag: "BookAdded", payload: { title: "Another", isbn: input.isbn }, backlinks: {} })
			const pinned = Command.make("Pinned", {
				description: "Adds a book, reading another book's loans.",
				offline: true,
				input,
				reads,
				emits: ["BookAdded"],
				handle,
			})
			const advisoryRead = Command.make("AdvisoryRead", {
				description: "Adds a book, reading another book's loans for display.",
				offline: true,
				input,
				reads,
				advisory: { loans: { reason: "display" } },
				emits: ["BookAdded"],
				handle,
			})
			const advisoryRequirement = Command.make("AdvisoryRequirement", {
				description: "Adds a book, if another is not on loan, both reads advisory.",
				offline: true,
				input,
				requires: (input) => [NotOnLoan.for({ book: input.book })],
				reads,
				advisory: { loans: { reason: "display" }, NotOnLoan: { reason: "the pin removed, for the test" } },
				emits: ["BookAdded"],
				handle,
			})
			for (const [command, isbn] of [[pinned, "1"], [advisoryRead, "2"], [advisoryRequirement, "3"]] as const) {
				const result = yield* command.execute({ book, isbn }).pipe(Effect.provideService(EventStore, spy))
				expect(result._tag).toBe("Success")
			}
			expect(checked).toEqual([true, false, false])
		}).pipe(Effect.provide(Memory.layer(libraryRegistry)))
	)
})

describe("handle(input, chain, { answers }) (AE12)", () => {
	const OpenLoanIds = Query.make("OpenLoanIds", {
		description: "The ids of a book's loans.",
		params: { book: Id("BookAdded") },
		sources: ({ book }) => Filter.tag("BookLoaned").tracesTo(book, { via: "book" }),
		fold: (f) => f.list((loan) => loan.id),
	})

	const OnLoan = Requirements.make("OnLoan", {
		over: OpenLoanIds,
		holds: (loans) => loans.length > 0,
		otherwise: Requirement.refuse("BookNotOnLoan", "The book is not on loan."),
	})

	it.effect("a handler backlinks the id its requirement's answer holds, folded once", () =>
		Effect.gen(function* () {
			const { book, mary } = yield* seed
			const seen: Array<unknown> = []
			const ReturnBook = Command.make("ReturnBook", {
				description: "Returns a book's loan; refused if it is not on loan.",
				offline: false,
				input: { book: Id.existing("BookAdded") },
				requires: (input) => [OnLoan.for({ book: input.book })],
				emits: ["BookReturned"],
				handle: (_input, chain, { answers }) => {
					seen.push(answers)
					return chain.add("return", { tag: "BookReturned", payload: {}, backlinks: { loan: answers.OnLoan.at(-1)! } })
				},
			})
			const loaned = yield* LoanBook.execute({ book, member: mary })
			const loan = loaned._tag === "Success" ? loaned.success.ids.loan : undefined
			expect(loan).toBeDefined()
			const returned = yield* ReturnBook.execute({ book })
			expect(returned._tag).toBe("Success")
			const store = yield* EventStore
			const stored = yield* store.getById(returned._tag === "Success" ? returned.success.ids.return : ("" as never))
			expect(stored.parents).toEqual({ loan })
			// Keyed by the requirement's name; the value its `holds` received.
			expect(seen).toEqual([{ OnLoan: [loan] }])
		}).pipe(Effect.provide(Memory.layer(libraryRegistry)))
	)

	it.effect("a builder requirement's answer is undefined, and a record command runs with answers too", () =>
		Effect.gen(function* () {
			const { book } = yield* seed
			const seen: Array<unknown> = []
			const Always = Requirements.make("Always", { otherwise: Requirement.refuse("Never", "Never refused.") })
				.input(S.Struct({}))
				.validate(() => Effect.succeed(true))
			const Checked = Command.make("Checked", {
				description: "Adds a book, if its requirements hold.",
				offline: true,
				input: { book: Id.existing("BookAdded"), isbn: S.String },
				requires: (input) => [Always.for({}), NotOnLoan.for({ book: input.book })],
				emits: ["BookAdded"],
				handle: (input, chain, { answers }) => {
					seen.push(answers)
					return chain.add("book", { tag: "BookAdded", payload: { title: "T", isbn: input.isbn }, backlinks: {} })
				},
			})
			const result = yield* Checked.execute({ book, isbn: "1" })
			expect(result._tag).toBe("Success")
			expect(seen).toEqual([{ Always: undefined, NotOnLoan: 0 }])
			// A record's requirements are checked as a written command's; their answers reach its derived handler.
			const { mary } = yield* seed
			const Loaned = Command.record("BookLoaned", {
				offline: false,
				requires: (input) => [NotOnLoan.for({ book: input.book })],
			})
			expect((yield* Loaned.execute({ book, member: mary }))._tag).toBe("Success")
			const again = yield* Loaned.execute({ book, member: mary })
			expect(again._tag === "Failure" ? again.failure._tag : again._tag).toBe("RequirementFailed")
		}).pipe(Effect.provide(Memory.layer(libraryRegistry)))
	)
})
