// The package's names (#536, JL-2 and JL-3): its functions live under one
// `JsonLogic` namespace with no name prefix, beside the three error classes
// and the types at the top level; the SQL compilers take an options object
// with a required `column`.

import { DatabaseSync, type SQLInputValue } from "node:sqlite"

import { describe, expect, it } from "@effect/vitest"
import { Effect, Schema as S } from "effect"

import * as Errors from "../errors.js"
import * as Package from "../index.js"

import type { JsonLogicValue } from "../index.js"

const PayloadSchema = S.Struct({ name: S.String, a: S.Struct({ b: S.Number }) })

const rule: JsonLogicValue = { and: [{ "==": [{ var: "name" }, "Ada"] }, { ">": [{ var: "a.b" }, 2] }] }

const rows: ReadonlyArray<readonly [number, unknown]> = [
	[1, { name: "Ada", a: { b: 3 } }],
	[2, { name: "Ada", a: { b: 1 } }],
	[3, { name: "Lin", a: { b: 5 } }],
]

/** A table `table (id INTEGER, <column> TEXT)` holding `rows` as JSON text, in an in-memory database. */
const databaseWith = (table: string, column: string): DatabaseSync => {
	const db = new DatabaseSync(":memory:")
	db.exec(`CREATE TABLE ${table} (id INTEGER, ${column} TEXT)`)
	const insert = db.prepare(`INSERT INTO ${table} (id, ${column}) VALUES (?, ?)`)
	for (const [id, payload] of rows) insert.run(id, JSON.stringify(payload))
	return db
}

describe("JsonLogic's names (#536)", () => {
	it.fails("#536: the package's functions are under one JsonLogic namespace, with no prefix", () => {
		expect(Object.keys(Package).sort()).toEqual([
			"JsonLogic",
			"JsonLogicFieldUndeclared",
			"JsonLogicOperatorUnsupported",
			"JsonLogicRuleMalformed",
		])
		// @ts-expect-error #536: not built yet
		const JsonLogic: Record<string, unknown> = Package.JsonLogic
		expect(Object.keys(JsonLogic).sort()).toEqual([
			"compileFragment",
			"evaluate",
			"introspect",
			"matches",
			"matchesUnsafe",
			"operators",
			"toPostgres",
			"toSqlite",
			"validate",
		])
		for (const [key, value] of Object.entries(JsonLogic)) {
			if (key !== "operators") expect(typeof value, key).toBe("function")
		}
		expect(Package.JsonLogicRuleMalformed).toBe(Errors.JsonLogicRuleMalformed)
	})

	it.fails("#536: toPostgres compiles a rule against the column it is given", () => {
		// @ts-expect-error #536: not built yet
		const JsonLogic = Package.JsonLogic
		const fields = JsonLogic.introspect(PayloadSchema)

		expect(JsonLogic.compileFragment(JsonLogic.toPostgres(rule, { fields, column: "payload" }), "pg")).toEqual({
			sql: "(payload->>$1 = $2 AND (payload->$3->>$4)::NUMERIC > $5)",
			params: ["name", "Ada", "a", "b", 2],
		})
		expect(
			JsonLogic.compileFragment(JsonLogic.toPostgres(rule, { fields, column: "payload", literalKeys: true }), "pg")
		).toEqual({
			sql: "(payload->>'name' = $1 AND (payload->'a'->>'b')::NUMERIC > $2)",
			params: ["Ada", 2],
		})

		// A second column, so the column cannot be the compiler's own.
		const bound = JsonLogic.compileFragment(JsonLogic.toPostgres(rule, { fields, column: "body" }), "pg")
		const literal = JsonLogic.compileFragment(
			JsonLogic.toPostgres(rule, { fields, column: "body", literalKeys: true }),
			"pg"
		)
		expect(bound).toEqual({
			sql: "(body->>$1 = $2 AND (body->$3->>$4)::NUMERIC > $5)",
			params: ["name", "Ada", "a", "b", 2],
		})
		expect(literal).toEqual({
			sql: "(body->>'name' = $1 AND (body->'a'->>'b')::NUMERIC > $2)",
			params: ["Ada", 2],
		})
		for (const { sql } of [bound, literal]) {
			expect(sql).not.toContain("payload")
			expect(sql).not.toContain("data")
		}
	})

	it.fails("#536: toSqlite compiles a rule against the column it is given", () => {
		// @ts-expect-error #536: not built yet
		const JsonLogic = Package.JsonLogic
		const fields = JsonLogic.introspect(PayloadSchema)

		const onPayload = JsonLogic.compileFragment(JsonLogic.toSqlite(rule, { fields, column: "payload" }), "sqlite")
		expect(onPayload).toEqual({
			sql: "(json_extract(payload, ?) = ? AND json_extract(payload, ?) > ?)",
			params: ["$.name", "Ada", "$.a.b", 2],
		})
		const t = databaseWith("t", "payload")
		expect(
			t.prepare(`SELECT id FROM t WHERE ${onPayload.sql}`).all(...(onPayload.params as ReadonlyArray<SQLInputValue>)).map((row) => row.id)
		).toEqual([1])

		// A second column, so the column cannot be the compiler's own.
		const onBody = JsonLogic.compileFragment(JsonLogic.toSqlite(rule, { fields, column: "body" }), "sqlite")
		expect(onBody.sql).toBe("(json_extract(body, ?) = ? AND json_extract(body, ?) > ?)")
		const u = databaseWith("u", "body")
		expect(u.prepare(`SELECT id FROM u WHERE ${onBody.sql}`).all(...(onBody.params as ReadonlyArray<SQLInputValue>)).map((row) => row.id)).toEqual([1])
	})

	it.effect.fails("#536: a rule is matched, evaluated and validated through JsonLogic", () =>
		Effect.gen(function* () {
			// @ts-expect-error #536: not built yet
			const JsonLogic = Package.JsonLogic
			const equal: JsonLogicValue = { "==": [{ var: "a.b" }, 1] }
			const nonsense: JsonLogicValue = { nonsense: [1] }

			expect(yield* JsonLogic.matches(equal, { a: { b: 1 } })).toBe(true)
			expect(yield* JsonLogic.matches(equal, { a: { b: 2 } })).toBe(false)
			expect(JsonLogic.matchesUnsafe(equal, { a: { b: 1 } })).toBe(true)
			expect(JsonLogic.matchesUnsafe(equal, { a: { b: 2 } })).toBe(false)

			expect(yield* JsonLogic.evaluate({ var: "a.b" }, { a: { b: 7 } })).toBe(7)
			expect(yield* JsonLogic.evaluate({ var: "a.b" }, { name: "Ada" })).toBeNull()

			expect(JsonLogic.validate(equal)).toBe(equal)
			let refusal: unknown
			try {
				JsonLogic.validate(nonsense)
			} catch (error) {
				refusal = error
			}
			expect(refusal).toMatchObject({ _tag: "JsonLogicOperatorUnsupported" })

			expect([...JsonLogic.operators].sort()).toEqual([
				"!",
				"!=",
				"!==",
				"<",
				"<=",
				"==",
				"===",
				">",
				">=",
				"and",
				"in",
				"or",
				"var",
			])

			// A second rule, under another operator.
			const member: JsonLogicValue = { in: [{ var: "name" }, ["Ada", "Lin"]] }
			expect(yield* JsonLogic.matches(member, { name: "Lin" })).toBe(true)
			expect(yield* JsonLogic.matches(member, { name: "Bo" })).toBe(false)
			expect(JsonLogic.matchesUnsafe(member, { name: "Lin" })).toBe(true)
			expect(JsonLogic.matchesUnsafe(member, { name: "Bo" })).toBe(false)
			const failure = yield* Effect.flip(JsonLogic.matches(nonsense, {}))
			expect(failure).toBeInstanceOf(Errors.JsonLogicOperatorUnsupported)
		}) as Effect.Effect<void, unknown>
	)
})
