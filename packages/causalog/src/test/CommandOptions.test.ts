/**
 * #500 (API G4d, CM-9): a command's options named for what they do. `unpinned` names the reads left out of
 * the conflict check, each with its reason (the command's `advisory` before); `tuning` sets how the command
 * runs (its `limits` before).
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect, Schema as S } from "effect"

import { DEFAULT_REQUIREMENT_CONCURRENCY } from "../CommandBuilder.js"
import { DraftEventChain } from "../DraftEventChain.js"
import { EventStore } from "../EventStore.js"
import { Memory } from "../memory.js"
import * as Model from "../Model.js"
import * as Requirement from "../Requirement.js"
import { MemoryTestLayer, stressRegistry } from "./fixtures.js"
import { BOOK, libraryRegistry } from "./libraryFixture.js"

import type { EventIdBrand } from "../GraphNode.js"

describe("#500: unpinned", () => {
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

	const input = { book: Id.existing("BookAdded"), isbn: S.String }
	const reads = (input: { readonly book: EventIdBrand<"BookAdded"> }) => ({
		loans: Filter.tag("BookLoaned").tracesTo(input.book, { via: "book" }),
	})
	const handle = (input: { readonly isbn: string }, chain: DraftEventChain<typeof libraryRegistry, {}, {}>) =>
		chain.add("book", { tag: "BookAdded", payload: { title: "Another", isbn: input.isbn }, backlinks: {} })
	/** A command that adds a book, reading another book's loans. */
	const reading = {
		description: "Adds a book, reading another book's loans.",
		offline: true,
		input,
		reads,
		emits: ["BookAdded"],
		handle,
	} as const
	/** The same, if the other book is not on loan. */
	const requiring = { ...reading, requires: (input: { readonly book: EventIdBrand<"BookAdded"> }) => [NotOnLoan.for({ book: input.book })] }

	it.effect.fails("#500: a command's unpinned reads are left out of the conflict check, each with a reason", () =>
		Effect.gen(function* () {
			const store = yield* EventStore
			const { ids } = yield* store.append(
				DraftEventChain.make(libraryRegistry).add("book", { tag: "BookAdded", payload: BOOK, backlinks: {} })
			)
			// Whether each append was checked against the captured context.
			const checked: Array<boolean> = []
			const spy = {
				...store,
				append: ((chain: never, options?: { readonly validatedAgainst?: unknown }) => {
					checked.push(options?.validatedAgainst !== undefined)
					return store.append(chain, options as never)
				}) as typeof store.append,
			}
			const pinned = Command.make("Pinned", reading)
			// @ts-expect-error #500: not built yet
			const unpinnedRead = Command.make("UnpinnedRead", { ...reading, unpinned: { loans: { reason: "display" } } })
			// @ts-expect-error #500: not built yet
			const unpinnedBoth = Command.make("UnpinnedBoth", { ...requiring, unpinned: { loans: { reason: "display" }, NotOnLoan: { reason: "the pin removed, for the test" } } })
			for (const [command, isbn] of [[pinned, "1"], [unpinnedRead, "2"], [unpinnedBoth, "3"]] as const) {
				const result = yield* command.execute({ book: ids.book, isbn }).pipe(Effect.provideService(EventStore, spy))
				expect(result._tag).toBe("Success")
			}
			expect(checked).toEqual([true, false, false])

			// The reason is required, at run time too.
			// @ts-expect-error #500: not built yet
			expect(() => Command.make("NoReason", { ...reading, unpinned: { loans: { reason: "" } } })).toThrow(/loans[\s\S]*reason|reason[\s\S]*loans/)
			// @ts-expect-error #500: not built yet
			expect(() => Command.make("NoReasonAtAll", { ...reading, unpinned: { loans: {} as never } })).toThrow(/loans[\s\S]*reason|reason[\s\S]*loans/)
		}).pipe(Effect.provide(Memory.layer(libraryRegistry)))
	)
})

describe("#500: tuning", () => {
	const { Command } = Model.kit(stressRegistry)

	it.layer(MemoryTestLayer())("test layer", (it) => {
		it.effect.fails("#500: a command's tuning sets how many requirements run at once", () =>
			Effect.gen(function* () {
				let running = 0
				let max = 0
				// Twelve requirements, each counting how many run at once.
				const counted = Array.from({ length: 12 }, (_, i) => counter(`Counted${i}`, () =>
					Effect.gen(function* () {
						running += 1
						max = Math.max(max, running)
						for (let i = 0; i < 5; i++) yield* Effect.yieldNow
						running -= 1
						return true
					})
				))
				const many = {
					description: "Lists twelve requirements.",
					offline: true,
					input: {},
					requires: () => counted.map((requirement) => requirement.for({})),
					emits: ["Organization"],
					handle: (_input: unknown, chain: DraftEventChain<typeof stressRegistry, {}, {}>) =>
						chain.add("org", { tag: "Organization", payload: {}, backlinks: {} }),
				} as const
				const peak = (command: { readonly execute: (input: {}) => Effect.Effect<{ readonly _tag: string }, unknown, never> }) =>
					Effect.gen(function* () {
						max = 0
						const result = yield* command.execute({})
						expect(result._tag).toBe("Success")
						return max
					})

				// @ts-expect-error #500: not built yet
				const one = Command.make("OneAtATime", { ...many, tuning: { requirementConcurrency: 1 } })
				// @ts-expect-error #500: not built yet
				const three = Command.make("ThreeAtATime", { ...many, tuning: { requirementConcurrency: 3 } })
				const untuned = Command.make("Untuned", many)
				expect(yield* peak(one as never)).toBe(1)
				expect(yield* peak(three as never)).toBe(3)
				expect(yield* peak(untuned as never)).toBe(DEFAULT_REQUIREMENT_CONCURRENCY)

				// @ts-expect-error #500: not built yet
				expect(() => Command.make("NoneAtATime", { ...many, tuning: { requirementConcurrency: 0 } })).toThrow(/requirementConcurrency/)
				// @ts-expect-error #500: not built yet
				expect(() => Command.make("NegativeBudget", { ...many, tuning: { contextRowBudget: -1 } })).toThrow(/contextRowBudget/)
			})
		)
	})
})

/**
 * A requirement written as the description the pipeline runs (as `CommandBuilder.test.ts`'s `described`): it
 * reads nothing, and its check is an effect, so the test can count how many run at once.
 */
const counter = <const Name extends string>(name: Name, check: () => Effect.Effect<Requirement.Outcome>) => {
	const metadata: Requirement.MetadataOf<Name, "CountedError", never> = {
		name,
		description: "Counts the requirements in flight.",
		otherwise: Requirement.refuse("CountedError", "never"),
		or: [],
	}
	const definition = {
		_tag: "Requirement" as const,
		name,
		metadata,
		inputSchema: S.Struct({}),
		definition: () =>
			Effect.succeed({
				filters: {},
				validate: () => Effect.map(check(), (outcome): Requirement.Checked => ({ outcome, answer: undefined })),
			}),
		for: (params: {}) => ({ _tag: "BoundRequirement" as const, requirement: definition, params }),
	}
	return definition as unknown as Requirement.Definition<{}, typeof stressRegistry, {}, typeof metadata, undefined>
}
