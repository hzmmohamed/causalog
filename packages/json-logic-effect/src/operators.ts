import { fieldUndeclared, operatorUnsupported, ruleMalformed } from "./errors.js"

import type { JsonLogicOperation, JsonLogicValue } from "./jsonlogic-types.js"

/** The comparison operators, each with exactly two operands. */
export const COMPARISON_OPERATORS = ["==", "===", "!=", "!==", ">", ">=", "<", "<="] as const

/**
 * Every operator this package accepts: the set the SQL compilers
 * (`JsonLogic.toPostgres`, `JsonLogic.toSqlite`) compile. `var` only
 * appears as an operand (a field reference), never as a rule.
 *
 * @since 0.1.0
 * @experimental
 */
export const operators = ["and", "or", "!", ...COMPARISON_OPERATORS, "in", "var"] as const

export type SupportedOperator = (typeof operators)[number]

const comparisonOperators: ReadonlySet<string> = new Set(COMPARISON_OPERATORS)

// A path segment feeds a JSON key access (Postgres `->`/`->>`, SQLite
// `json_extract`'s `$.path`); see `jsonlogic-to-sql.ts`.
const SAFE_PATH_SEGMENT = /^(?:[A-Za-z_][A-Za-z0-9_]*|\d+)$/

export function isSafePath(path: string): boolean {
	return path.split(".").every((segment) => SAFE_PATH_SEGMENT.test(segment))
}

export function isOperation(value: unknown): value is JsonLogicOperation {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isLiteral(value: unknown): boolean {
	if (value === null || typeof value === "string" || typeof value === "boolean") return true
	return typeof value === "number" && Number.isFinite(value)
}

function fail(message: string, rule: unknown): never {
	throw ruleMalformed(message, rule)
}

/** The single operator of an operation object; refuses none or several. */
function operatorOf(operation: JsonLogicOperation): string {
	const keys = Object.keys(operation)
	if (keys.length !== 1) {
		fail(`A JSON Logic operation has exactly one operator; got ${keys.length}.`, operation)
	}
	return keys[0]!
}

/** `{ var: "a.b" }`: a string path of safe segments. Nothing else is a field reference. */
function isVar(value: unknown): boolean {
	if (!isOperation(value)) return false
	const keys = Object.keys(value)
	return keys.length === 1 && keys[0] === "var"
}

function checkVar(value: JsonLogicOperation): void {
	const path = value["var"]
	if (typeof path !== "string" || path.length === 0) {
		fail("A 'var' path must be a non-empty string.", value)
	}
	if (!isSafePath(path)) throw fieldUndeclared(path, value, `Invalid field path "${path}".`)
}

function checkRule(rule: unknown): void {
	if (typeof rule === "boolean") return
	if (!isOperation(rule)) {
		fail("A rule is true, false or an operation object.", rule)
	}
	const operator = operatorOf(rule)
	const args: unknown = rule[operator]

	if (operator === "and" || operator === "or") {
		if (!Array.isArray(args)) fail(`'${operator}' takes a list of rules.`, rule)
		args.forEach(checkRule)
		return
	}

	if (operator === "!") {
		if (Array.isArray(args)) {
			if (args.length !== 1) fail("'!' takes one rule.", rule)
			checkRule(args[0])
		} else {
			checkRule(args)
		}
		return
	}

	if (comparisonOperators.has(operator)) {
		if (!Array.isArray(args) || args.length !== 2) {
			fail(`'${operator}' takes exactly two operands.`, rule)
		}
		const [left, right] = args as [unknown, unknown]
		if (!isVar(left)) fail("Left side of comparison must be a 'var' operator.", rule)
		checkVar(left as JsonLogicOperation)
		if (isVar(right)) checkVar(right as JsonLogicOperation)
		else if (!isLiteral(right)) {
			fail("Right side of comparison must be a 'var' operator or a primitive literal.", rule)
		}
		return
	}

	if (operator === "in") {
		if (!Array.isArray(args) || args.length !== 2) fail("'in' takes exactly two operands.", rule)
		const [first, second] = args as [unknown, unknown]
		if (isVar(first) && Array.isArray(second)) {
			checkVar(first as JsonLogicOperation)
			if (!second.every(isLiteral)) {
				fail(
					"'in' candidate list may only contain string, number, boolean, or null values.",
					rule
				)
			}
			return
		}
		if (!isLiteral(first)) {
			fail("'in' operator's needle must be a string, number, boolean, or null.", rule)
		}
		if (!isVar(second)) fail("'in' operator must target a 'var' field.", rule)
		checkVar(second as JsonLogicOperation)
		return
	}

	if (operator === "var") fail("A 'var' is an operand, not a rule.", rule)

	throw operatorUnsupported(
		operator,
		rule,
		`Unsupported JSON Logic operator '${operator}' (supported: ${operators.join(", ")}).`
	)
}

/**
 * Checks an untyped rule against the operator set and the shapes the SQL
 * compilers accept (see `TypedRulesLogic`), without a schema: field paths
 * are checked for safe segments here and against the payload schema when
 * compiled. Returns the rule; throws `JsonLogicOperatorUnsupported`,
 * `JsonLogicRuleMalformed` or `JsonLogicFieldUndeclared` otherwise.
 *
 * **Example** (Checking a rule that comes from outside)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { JsonLogic } from "json-logic-effect"
 *
 * // A rule from a request body or a saved filter: checked before it is used
 * export const rule = JsonLogic.validate(JSON.parse('{"==":[{"var":"isbn"},"978-0141439549"]}'))
 *
 * // Fails with JsonLogicRuleMalformed: a comparison takes exactly two operands
 * export const between = Effect.try({
 *   try: () => JsonLogic.validate({ "<": [{ var: "day" }, "2026-12-01", "2026-12-31"] }),
 *   catch: (error) => error
 * })
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export function validate(rule: unknown): JsonLogicValue {
	checkRule(rule)
	return rule as JsonLogicValue
}
