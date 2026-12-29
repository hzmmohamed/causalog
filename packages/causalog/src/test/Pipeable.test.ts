/**
 * #371 (G8b, X-5): queries, commands, requirements, filters and models are `Pipeable`, as Effect's values are, and
 * `pipe` adds nothing a value's keys, a filter's JSON or the registry's fingerprint could see.
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"

import { BookIsAvailable, LoanBook, OpenLoans } from "../../examples/library/commands-lending.js"
import { Memory } from "../memory.js"
import * as Model from "../Model.js"
import * as Registry from "../Registry.js"
import { libraryRegistry, seedLibrary } from "./libraryFixture.js"

const { Filter } = Model.kit(libraryRegistry)

const library = Model.make("Library", { events: libraryRegistry, commands: [LoanBook], queries: [OpenLoans] })

describe("#371: definitions pipe", () => {
	it.effect.fails("#371: queries, commands, requirements, filters and models pipe", () =>
		Effect.gen(function* () {
			const { book } = yield* seedLibrary.pipe(Effect.provide(Memory.layer(libraryRegistry)))
			const values = [
				OpenLoans,
				LoanBook,
				BookIsAvailable,
				Filter.tag("BookLoaned"),
				Filter.or(Filter.tag("BookLoaned"), Filter.tag("BookAdded")),
				library,
				// The second set: a refined filter, and a model of no commands.
				Filter.tag("BookLoaned").tracesTo(book, { via: "book" }),
				Model.make("Shelf", { events: libraryRegistry, commands: [], queries: [OpenLoans] }),
			] as const

			for (const x of values) {
				// @ts-expect-error #371: not built yet
				expect(x.pipe()).toBe(x)

				// @ts-expect-error #371: not built yet
				const wrapped: ReadonlyArray<unknown> = x.pipe((v: unknown) => [v])
				expect(wrapped).toEqual([x])
				expect(wrapped[0]).toBe(x)

				const calls: Array<string> = []
				const f = (v: unknown) => {
					calls.push("f")
					return { f: v }
				}
				const g = (w: { readonly f: unknown }) => {
					calls.push("g")
					return { g: w }
				}
				// @ts-expect-error #371: not built yet
				const piped: { readonly g: { readonly f: unknown } } = x.pipe(f, g)
				expect(calls).toEqual(["f", "g"])
				expect(piped).toEqual({ g: { f: x } })
				expect(piped.g.f).toBe(x)
			}
		})
	)

	it("#371: a definition's keys and a filter's JSON are what they were", () => {
		expect(Object.keys(OpenLoans)).toEqual([
			"_tag",
			"name",
			"description",
			"registry",
			"params",
			"sources",
			"template",
			"fold",
			"bound",
		])
		expect(Object.keys(LoanBook)).toEqual([
			"name",
			"metadata",
			"inputSchema",
			"emits",
			"replySchema",
			"requirementErrors",
			"execute",
			"plan",
			"runPlan",
		])
		expect(Object.keys(BookIsAvailable)).toEqual(["_tag", "metadata", "inputSchema", "over", "definition", "name", "for"])
		expect(Object.keys(library)).toEqual([
			"_tag",
			"name",
			"events",
			"commands",
			"queries",
			"rules",
			"horizonOnly",
			"warnings",
			"actor",
		])
		expect(Object.keys(Filter.tag("BookLoaned"))).toEqual(["_tag", "eventTag", "payloadPredicate", "lineage"])
		expect(Object.keys(Filter.or(Filter.tag("BookLoaned"), Filter.tag("BookAdded")))).toEqual([
			"_tag",
			"filters",
			"eventTags",
		])
		expect(JSON.stringify(Filter.tag("BookLoaned"))).toBe(
			'{"_tag":"LineageEventFilter","eventTag":"BookLoaned","payloadPredicate":true,"lineage":{}}'
		)
		expect(Registry.fingerprint(libraryRegistry)).toBe("bciqat7qasqpzijvl64bpaex7v75ehthdcia7ufkvqzdcfmyn3mqicaq")
	})
})
