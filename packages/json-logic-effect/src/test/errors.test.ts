/**
 * JSON Logic's errors named by what is wrong with a rule (#523, JL-1): an operator outside the set, a rule of the
 * wrong shape (a literal holding NUL among them), and a field the payload schema does not declare, each a schema
 * class; and `matches` as an Effect, with `matchesUnsafe` throwing for a hot path.
 */
import { describe, expect, it } from "vitest"
import { Effect, Schema as S } from "effect"

import * as JsonLogic from "../index.js"

import type { JsonLogicValue } from "../jsonlogic-types.js"

/** The payload schema the rules are compiled against. */
const fields = JsonLogic.introspectSchema(S.Struct({ n: S.Number, name: S.String, a: S.Struct({ b: S.Number }) }))

/** The two SQL compilers: each builds a predicate from a rule and the payload's fields. */
const compilers = [
	["Postgres", (rule: JsonLogicValue) => JsonLogic.jsonLogicToPostgresWhere(rule, fields, "payload")],
	["SQLite", (rule: JsonLogicValue) => JsonLogic.jsonLogicToSqliteWhere(rule, fields, "payload")],
] as const

/** What building a predicate from `rule` throws. */
const refusal = (build: (rule: JsonLogicValue) => unknown, rule: unknown): { readonly _tag?: unknown; readonly message?: unknown } => {
	try {
		build(rule as JsonLogicValue)
	} catch (error) {
		return error as { readonly _tag?: unknown; readonly message?: unknown }
	}
	throw new Error(`built a predicate from ${JSON.stringify(rule)}`)
}

/** A schema class's instance: its constructor is a schema. */
const isSchemaClass = (error: object): boolean => S.isSchema(error.constructor)

describe("JSON Logic's errors (#523)", () => {
	it.fails("#523: a JSON Logic rule is refused by what is wrong with it", async () => {
		for (const [, build] of compilers) {
			const unsupported = refusal(build, { nonsense: [1] })
			expect(unsupported._tag).toBe("JsonLogicOperatorUnsupported")
			expect(unsupported.message).toContain("nonsense")
			expect(isSchemaClass(unsupported)).toBe(true)

			// Three operands, where the compilers take two.
			const threeOperands = refusal(build, { "<": [{ var: "n" }, 1, 3] })
			expect(threeOperands._tag).toBe("JsonLogicRuleMalformed")
			expect(isSchemaClass(threeOperands)).toBe(true)

			const undeclared = refusal(build, { "==": [{ var: "colour" }, "red"] })
			expect(undeclared._tag).toBe("JsonLogicFieldUndeclared")
			expect(undeclared.message).toContain("colour")
			expect(isSchemaClass(undeclared)).toBe(true)

			const nul = refusal(build, { "==": [{ var: "name" }, "a\u0000b"] })
			expect(nul._tag).toBe("JsonLogicRuleMalformed")
			expect(isSchemaClass(nul)).toBe(true)
		}

		expect(Object.keys(await import("../index.js"))).not.toContain("JsonLogicError")
	})

	it.fails("#523: matches is an Effect, and matchesUnsafe throws for a hot path", async () => {
		const sets: ReadonlyArray<readonly [rule: JsonLogicValue, matching: unknown, other: unknown]> = [
			[{ "==": [{ var: "n" }, 1] }, { n: 1 }, { n: 2 }],
			// A nested var.
			[{ "==": [{ var: "a.b" }, 1] }, { a: { b: 1 } }, { a: { b: 2 } }],
		]
		for (const [rule, matching, other] of sets) {
			// @ts-expect-error #523: not built yet
			expect(await Effect.runPromise(JsonLogic.matches(rule, matching))).toBe(true)
			// @ts-expect-error #523: not built yet
			expect(await Effect.runPromise(JsonLogic.matches(rule, other))).toBe(false)
			// @ts-expect-error #523: not built yet
			expect(JsonLogic.matchesUnsafe(rule, matching)).toBe(true)
			// @ts-expect-error #523: not built yet
			expect(JsonLogic.matchesUnsafe(rule, other)).toBe(false)
		}

		// @ts-expect-error #523: not built yet
		const unsupported = await Effect.runPromise(Effect.flip(JsonLogic.matches({ nonsense: [1] }, { n: 1 })))
		expect(unsupported).toMatchObject({ _tag: "JsonLogicOperatorUnsupported" })
		// @ts-expect-error #523: not built yet
		expect(() => JsonLogic.matchesUnsafe({ nonsense: [1] }, { n: 1 })).toThrow(expect.objectContaining({ _tag: "JsonLogicOperatorUnsupported" }))
	})
})
