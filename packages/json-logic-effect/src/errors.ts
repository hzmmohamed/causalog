import * as Schema from "effect/Schema"

/**
 * A rule uses an operator this package cannot evaluate or compile: one outside
 * `JsonLogic.operators`. `operator` is its name, `rule` the (sub)rule that
 * holds it. Raised when a rule is validated (`JsonLogic.validate`, which a
 * filter runs when it is built), compiled to SQL, or matched.
 *
 * @since 0.1.0
 * @experimental
 */
export class JsonLogicOperatorUnsupported extends Schema.TaggedError<JsonLogicOperatorUnsupported>()(
	"JsonLogicOperatorUnsupported",
	{
		message: Schema.String,
		operator: Schema.String,
		/** The (sub)rule that was refused. */
		rule: Schema.Unknown,
	}
) {}

/**
 * A rule's shape is not one this package takes: an operation with no operator
 * or several, the wrong number of operands (a comparison takes exactly two),
 * a side that must be a field reference and is not, a candidate or needle
 * that is not a literal, or a literal holding a NUL character or a
 * non-finite number. `message` says which, `rule` is the (sub)rule.
 *
 * @since 0.1.0
 * @experimental
 */
export class JsonLogicRuleMalformed extends Schema.TaggedError<JsonLogicRuleMalformed>()("JsonLogicRuleMalformed", {
	message: Schema.String,
	/** The (sub)rule that was refused. */
	rule: Schema.Unknown,
}) {}

/**
 * A `var` names a field the payload schema does not declare, or a path that
 * cannot name one (a segment that is neither an identifier nor an index).
 * `path` is the field's path as the rule wrote it.
 *
 * @since 0.1.0
 * @experimental
 */
export class JsonLogicFieldUndeclared extends Schema.TaggedError<JsonLogicFieldUndeclared>()(
	"JsonLogicFieldUndeclared",
	{
		message: Schema.String,
		path: Schema.String,
		/** The (sub)rule that was refused. */
		rule: Schema.Unknown,
	}
) {}

/**
 * What refuses a rule: its operator, its shape, or a field it names.
 *
 * @since 0.1.0
 * @experimental
 */
export type JsonLogicFailure = JsonLogicOperatorUnsupported | JsonLogicRuleMalformed | JsonLogicFieldUndeclared

/** Whether `value` is one of the three refusals of a rule. */
export const isJsonLogicFailure = (value: unknown): value is JsonLogicFailure =>
	value instanceof JsonLogicOperatorUnsupported ||
	value instanceof JsonLogicRuleMalformed ||
	value instanceof JsonLogicFieldUndeclared

/** The refusal of an operator outside the supported set. */
export const operatorUnsupported = (operator: string, rule: unknown, message?: string): JsonLogicOperatorUnsupported =>
	new JsonLogicOperatorUnsupported({
		message: message ?? `Unsupported JSON Logic operator '${operator}'.`,
		operator,
		rule,
	})

/** The refusal of a rule of the wrong shape. */
export const ruleMalformed = (message: string, rule: unknown): JsonLogicRuleMalformed =>
	new JsonLogicRuleMalformed({ message, rule })

/** The refusal of a field the payload schema does not declare. */
export const fieldUndeclared = (path: string, rule: unknown, message?: string): JsonLogicFieldUndeclared =>
	new JsonLogicFieldUndeclared({
		message: message ?? `The payload schema declares no field "${path}".`,
		path,
		rule,
	})
