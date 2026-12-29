import * as Effect from "effect/Effect"

import { isJsonLogicFailure, operatorUnsupported, ruleMalformed } from "./errors.js"

import type { JsonLogicFailure } from "./errors.js"
import type { JsonLogicRule, JsonLogicValue } from "./jsonlogic-types.js"

// --- Type Definitions ---
export type { JsonLogicRule } from "./jsonlogic-types.js"

// The general result type: most operators resolve to a boolean, but a bare
// `{ var: "..." }` rule resolves to the value found at that path, which can
// be anything the external `data` holds.
export type EvaluationEffect = Effect.Effect<unknown, JsonLogicFailure, never>

// ====================================================================
// The predicate semantics (DR-02), shared by the three engines
// ====================================================================
//
// The in-memory engine below and the two SQL dialects
// (`jsonlogic-to-sql.ts`) evaluate a rule over the *encoded* payload with
// one set of rules, checked by causalog's conformance table
// (`PredicateConformance.test.ts`):
//
// 1. A missing field equals `null`.
// 2. A comparison with `null` on either side never matches: `==`, `!=`,
//    the orderings and `in` are all false (SQL's unknown, collapsed to "no
//    match" at the comparison, so `!` of it matches).
// 3. No coercion: two values compare only when they are the same scalar
//    type (both strings, both finite numbers, both booleans). Otherwise
//    they are simply not equal: `==`/`===` false, `!=`/`!==` true, every
//    ordering false. `"5"` never equals `5`; an array or object equals
//    nothing.
// 4. Strings (and so dates, which are compared as their encoded ISO
//    strings) order by Unicode code point; numbers numerically; `false`
//    before `true`.
// 5. `==` and `===` are the same operator, as are `!=` and `!==`.

/** A scalar a comparison can order: the same JSON type on both sides. */
type Scalar = string | number | boolean

const scalarKind = (value: unknown): "string" | "number" | "boolean" | undefined => {
	switch (typeof value) {
		case "string":
			return "string"
		case "number":
			return Number.isFinite(value) ? "number" : undefined
		case "boolean":
			return "boolean"
		default:
			return undefined
	}
}

/** Strings by Unicode code point (what SQLite's BINARY and Postgres' `COLLATE "C"` do over UTF-8). */
const compareCodePoints = (a: string, b: string): number => {
	const ai = a[Symbol.iterator]()
	const bi = b[Symbol.iterator]()
	for (;;) {
		const x = ai.next()
		const y = bi.next()
		if (x.done === true) return y.done === true ? 0 : -1
		if (y.done === true) return 1
		const d = x.value.codePointAt(0)! - y.value.codePointAt(0)!
		if (d !== 0) return d
	}
}

const compareScalars = (a: Scalar, b: Scalar): number =>
	typeof a === "string"
		? compareCodePoints(a, b as string)
		: Number(a) === Number(b)
			? 0
			: Number(a) < Number(b)
				? -1
				: 1

/**
 * One comparison under DR-02: `null`/missing on either side is false for
 * every operator; values of different types are unequal and unordered.
 */
export const compareValues = (operator: string, a: unknown, b: unknown): boolean => {
	if (a === null || a === undefined || b === null || b === undefined) return false
	const kind = scalarKind(a)
	const comparable = kind !== undefined && kind === scalarKind(b)
	switch (operator) {
		case "==":
		case "===":
			return comparable && compareScalars(a as Scalar, b as Scalar) === 0
		case "!=":
		case "!==":
			return !comparable || compareScalars(a as Scalar, b as Scalar) !== 0
		case ">":
			return comparable && compareScalars(a as Scalar, b as Scalar) > 0
		case ">=":
			return comparable && compareScalars(a as Scalar, b as Scalar) >= 0
		case "<":
			return comparable && compareScalars(a as Scalar, b as Scalar) < 0
		case "<=":
			return comparable && compareScalars(a as Scalar, b as Scalar) <= 0
		default:
			// Internal: the callers pass only the comparison operators.
			throw new Error(`Unsupported comparison operator: ${operator}`)
	}
}

// An operator's argument is either a bare value (`{ "!": true }`) or an
// array of arguments (`{ and: [a, b] }`); normalize to the array form.
function toArgList(value: JsonLogicValue): ReadonlyArray<JsonLogicValue> {
	return Array.isArray(value) ? value : [value]
}

function isIndexable(value: unknown): value is Readonly<Record<string, unknown>> {
	return typeof value === "object" && value !== null
}

function isOperation(value: unknown): value is Readonly<Record<string, JsonLogicValue>> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** The value at a dot path; a missing field is `null` (DR-02). */
function resolveVar(path: string, data: unknown): unknown {
	const value = path
		.split(".")
		.reduce<unknown>(
			(current, part) =>
				isIndexable(current) && Object.hasOwn(current, part) ? current[part] : undefined,
			data
		)
	return value === undefined ? null : value
}

function varPath(rule: Readonly<Record<string, JsonLogicValue>>): string {
	const path = toArgList(rule["var"]!)[0]
	if (typeof path !== "string") {
		throw ruleMalformed("Var path must be a string.", rule)
	}
	return path
}

/** An operand: a `{ var }` field reference or a literal. */
function operand(value: JsonLogicValue, data: unknown): unknown {
	if (isOperation(value)) {
		if (Object.keys(value)[0] === "var") return resolveVar(varPath(value), data)
		throw ruleMalformed("An operand is a 'var' field reference or a literal.", value)
	}
	return value
}

/**
 * Does `data` (an encoded payload) satisfy `rule`, under the predicate
 * semantics above? Synchronous, for a hot path; throws
 * `JsonLogicOperatorUnsupported` or `JsonLogicRuleMalformed` for an operator
 * or shape outside the supported set. {@link matches} is the same check as
 * an Effect.
 *
 * **Example** (Matching a payload on a hot path)
 *
 * ```ts
 * import { JsonLogic } from "json-logic-effect"
 *
 * // A loan's payload, as stored
 * const loan = { day: "2026-12-29" }
 *
 * // true: ISO days order as strings
 * export const thisMonth = JsonLogic.matchesUnsafe({ ">=": [{ var: "day" }, "2026-12-01"] }, loan)
 *
 * // false: no coercion, "5" never equals 5
 * export const coerced = JsonLogic.matchesUnsafe({ "==": [{ var: "copies" }, 5] }, { copies: "5" })
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export function matchesUnsafe(rule: JsonLogicRule, data: unknown): boolean {
	return matchRule(rule, data)
}

/**
 * Does `data` (an encoded payload) satisfy `rule`, under the predicate
 * semantics above? Succeeds with the answer, and fails with
 * `JsonLogicOperatorUnsupported` or `JsonLogicRuleMalformed` for an operator
 * or shape outside the supported set. {@link matchesUnsafe} answers the same
 * without an Effect, throwing instead.
 *
 * **Example** (Matching a payload, and a missing field)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { JsonLogic } from "json-logic-effect"
 *
 * const rule = { "==": [{ var: "isbn" }, "978-0141439549"] }
 *
 * export const program = Effect.gen(function* () {
 *   const same = yield* JsonLogic.matches(rule, { title: "Middlemarch", isbn: "978-0141439549" })
 *   // A missing field is null, and a comparison with null never matches
 *   const missing = yield* JsonLogic.matches(rule, { title: "Middlemarch" })
 *   return { same, missing } // { same: true, missing: false }
 * })
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const matches = (rule: JsonLogicRule, data: unknown): Effect.Effect<boolean, JsonLogicFailure> =>
	refusalsOf(() => matchRule(rule, data))

/** Runs `evaluate`: a refusal of the rule is the Effect's failure, anything else it throws a defect. */
const refusalsOf = <A>(evaluate: () => A): Effect.Effect<A, JsonLogicFailure> =>
	Effect.suspend(() => {
		try {
			return Effect.succeed(evaluate())
		} catch (error) {
			return isJsonLogicFailure(error) ? Effect.fail(error) : Effect.die(error)
		}
	})

/** The synchronous matcher behind {@link matches} and {@link matchesUnsafe}. */
function matchRule(rule: JsonLogicRule, data: unknown): boolean {
	if (!isOperation(rule)) {
		if (typeof rule === "boolean") return rule
		throw ruleMalformed("A rule is true, false or an operation object.", rule)
	}
	const operator = Object.keys(rule)[0]
	if (operator === undefined) {
		throw ruleMalformed("A JSON Logic operation has exactly one operator; got 0.", rule)
	}
	const args = toArgList(rule[operator]!)

	switch (operator) {
		case "and":
			return args.every((arg) => matchRule(arg, data))
		case "or":
			return args.some((arg) => matchRule(arg, data))
		case "!":
			return !matchRule(args[0]!, data)

		case "==":
		case "===":
		case "!=":
		case "!==":
		case ">":
		case ">=":
		case "<":
		case "<=":
			// Exactly two operands, as the SQL compilers take: the three-operand
			// "between" form of `<`/`<=` is refused, not half-evaluated.
			if (args.length !== 2) {
				throw ruleMalformed(`'${operator}' takes exactly two operands.`, rule)
			}
			return compareValues(operator, operand(args[0]!, data), operand(args[1]!, data))

		// A value in a literal list (`[field, [a, b]]`), or an array field
		// containing a value (`[value, field]`); `null` is never a member.
		case "in": {
			if (args.length !== 2) {
				throw ruleMalformed("'in' takes exactly two operands.", rule)
			}
			const [first, second] = args as [JsonLogicValue, JsonLogicValue]
			const needle = operand(first, data)
			const haystack = Array.isArray(second) ? second : operand(second, data)
			if (!Array.isArray(haystack)) return false
			return haystack.some((item) => compareValues("==", needle, item))
		}

		case "var":
			throw ruleMalformed("A 'var' is an operand, not a rule.", rule)

		default:
			throw operatorUnsupported(operator, rule)
	}
}

// --- The JSON Logic Evaluation Function ---
/**
 * Evaluates `rule` over `data` as an effect: a bare `{ var }` rule resolves
 * to the field's value (`null` when missing); every other rule to whether it
 * matches ({@link matches}). Fails with `JsonLogicOperatorUnsupported` or
 * `JsonLogicRuleMalformed`.
 *
 * **Example** (A field's value, or whether a rule matches)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { JsonLogic } from "json-logic-effect"
 *
 * const book = { title: "Middlemarch", isbn: "978-0141439549" }
 *
 * export const program = Effect.gen(function* () {
 *   // A bare `var` rule: the field's value
 *   const title = yield* JsonLogic.evaluate({ var: "title" }, book)
 *   // Any other rule: whether it matches
 *   const added = yield* JsonLogic.evaluate({ "==": [{ var: "isbn" }, "978-0141439549"] }, book)
 *   return { title, added } // { title: "Middlemarch", added: true }
 * })
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export function evaluate(rule: JsonLogicRule, data: unknown): EvaluationEffect {
	if (isOperation(rule) && Object.keys(rule)[0] === "var") {
		return refusalsOf(() => resolveVar(varPath(rule), data))
	}
	if (!isOperation(rule)) return Effect.succeed(Boolean(rule))
	return matches(rule, data)
}
