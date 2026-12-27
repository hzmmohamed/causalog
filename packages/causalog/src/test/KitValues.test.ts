/**
 * #499 (FL-1, CM-6, CM-7): definitions come from the kit, and running comes from the root. The root exports
 * no value a model is defined with (`Filter`, `Requirement`, `Rule`, `Command`), the kit of a registry has
 * every one, `Rule` included, and a command's types are read from the command under `Commands`, not by a
 * registry and a name. The type-level halves are in the implementation's `*.test.types.ts`.
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "@effect/vitest"
import { Effect, Stream } from "effect"

import { LoanBook, OpenLoans } from "../../examples/library/commands-lending.js"
import { EventStore } from "../EventStore.js"
import { Memory } from "../memory.js"
import * as Model from "../Model.js"
import { libraryRegistry, seedLibrary } from "./libraryFixture.js"

const repo = join(import.meta.dirname, "..", "..", "..", "..")

/** The section of the API report from the line `heading` to the next line that starts with `## `. */
const reportSection = (heading: string): string => {
	const lines = readFileSync(join(repo, "api", "causalog.api.md"), "utf8").split("\n")
	const start = lines.indexOf(heading)
	if (start === -1) throw new Error(`no line ${heading} in api/causalog.api.md`)
	const end = lines.findIndex((line, i) => i > start && line.startsWith("## "))
	return lines.slice(start + 1, end === -1 ? undefined : end).join("\n")
}

describe("#499: the kit's values", () => {
	it.fails("#499: the root exports no value a model is defined with, and the kit has every one", async () => {
		const root = Object.keys(await import("../index.js"))
		const kit = Object.keys(Model.kit(libraryRegistry))
		expect({
			definitionsAtTheRoot: ["Filter", "Requirement", "Rule", "Command"].filter((name) => root.includes(name)),
			runningAtTheRoot: ["Registry", "Model", "Commands", "Queries", "Reducers", "Actor"].filter((name) =>
				root.includes(name)
			),
			inTheKit: ["Filter", "Requirement", "Rule", "Command", "Query", "Id", "refuse"].filter((name) => kit.includes(name)),
		}).toEqual({
			definitionsAtTheRoot: [],
			runningAtTheRoot: ["Registry", "Model", "Commands", "Queries", "Reducers", "Actor"],
			inTheKit: ["Filter", "Requirement", "Rule", "Command", "Query", "Id", "refuse"],
		})
	})

	it.fails("#499: a rule made from the kit is a rule Model.make takes and checks", () => {
		// @ts-expect-error #499: not built yet
		const { Rule } = Model.kit(libraryRegistry)
		// @ts-expect-error #499: not built yet
		const always = Rule.always("OneOpenLoanPerBook", { over: OpenLoans, forEach: "BookAdded", holds: (loans) => loans.length <= 1 })
		expect({ _tag: always._tag, kind: always.kind, name: always.name }).toEqual({
			_tag: "Rule",
			kind: "always",
			name: "OneOpenLoanPerBook",
		})
		expect(always.over).toBe(OpenLoans)

		// @ts-expect-error #499: not built yet
		const stable = Rule.stable("LoansOnlyClose", { over: OpenLoans, forEach: "BookAdded", holds: ({ before, after }) => after.length <= before.length + 1 })
		expect(stable.kind).toBe("stable")
		// @ts-expect-error #499: not built yet
		const sometimes = Rule.sometimes("SomeBookOnLoan", { over: OpenLoans, forEach: "BookAdded", holds: (loans) => loans.length > 0 })
		expect(sometimes.kind).toBe("sometimes")

		const model = Model.make("Library", {
			events: libraryRegistry,
			commands: [LoanBook],
			queries: [OpenLoans],
			rules: [always, stable],
		})
		expect(model.rules[0]).toBe(always)
		expect(model.rules[1]).toBe(stable)

		// @ts-expect-error #499: not built yet
		const unknown = Rule.always("NopeLoans", { over: OpenLoans, forEach: "Nope" as never, holds: (loans) => loans.length <= 1 })
		let refused: unknown
		try {
			Model.make("Library", { events: libraryRegistry, commands: [LoanBook], queries: [OpenLoans], rules: [unknown] })
		} catch (error) {
			refused = error
		}
		expect(refused).toBeInstanceOf(Model.ModelInvalid)
		expect((refused as Model.ModelInvalid).problems).toContainEqual({
			_tag: "RuleForEachUnknownTag",
			rule: "NopeLoans",
			tag: "Nope",
		})
	})

	it.fails("#499: a command's types are read from the command under Commands, not by a registry and a name", () => {
		const root = reportSection("## `.`")
		const rows = ["InputOf", "ReplyOf", "ErrorsOf", "CommandName", "DefinitionOf", "InputEncodedOf"].filter((name) =>
			root.split("\n").some((line) => line.startsWith(`| \`${name}\` |`))
		)
		const commands = readFileSync(join(import.meta.dirname, "..", "Commands.ts"), "utf8")
		const exported = ["InputOf", "SuccessOf", "FailureOf"].filter((name) =>
			new RegExp(`^export\\b[^\\n]*\\b${name}\\b`, "m").test(commands)
		)
		expect({ rows, exported }).toEqual({ rows: [], exported: ["InputOf", "SuccessOf", "FailureOf"] })
	})

	it.effect("#499: the kit's Filter reads the events it read before", () =>
		Effect.gen(function* () {
			const { Filter } = Model.kit(libraryRegistry)
			const ids = yield* seedLibrary
			const store = yield* EventStore
			const loans = Array.from(
				yield* Stream.runCollect(yield* store.query(Filter.tag("BookLoaned").tracesTo(ids.book, { via: "book" })))
			)
			expect(loans.map((event) => event.id)).toEqual([ids.loan])
			const roots = Array.from(
				yield* Stream.runCollect(yield* store.query(Filter.or(Filter.tag("BookAdded"), Filter.tag("MemberRegistered"))))
			)
			expect(roots.map((event) => event.tag).sort()).toEqual(["BookAdded", "MemberRegistered"])
		}).pipe(Effect.provide(Memory.layer(libraryRegistry)))
	)
})
