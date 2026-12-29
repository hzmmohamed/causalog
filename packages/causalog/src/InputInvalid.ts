/**
 * `InputInvalid`: a command's input or a query's parameters did not decode
 * with their schema. `Commands.run`, `plan` and `runPlan` fail with it, as do
 * `Queries.run` and `watch`, and `@causalog/api` answers it as it is (HTTP
 * 400), so a client reads the same error as code in process.
 *
 * @module
 */
import { Effect, Schema as S, SchemaAST, SchemaIssue } from "effect"

/**
 * The input of command `command`, or the parameters of query `query`, did not
 * decode with their schema. `path` is where (`["book"]`: the field `book`;
 * empty: the whole input), and `message` names the command or query, the
 * field and what it should be (`an id of a BookAdded event`). Nothing was
 * read or appended.
 *
 * @since 0.1.0
 * @public
 */
export class InputInvalid extends S.TaggedError<InputInvalid>()("InputInvalid", {
	message: S.String,
	command: S.optional(S.String),
	query: S.optional(S.String),
	path: S.Array(S.Union([S.String, S.Number])),
}) {
	/**
	 * The `InputInvalid` of a decode (or encode) of `schema` that failed with
	 * `error`, for the command or query `at`: its first problem, with the
	 * field's path and, for an id field, the tag the id should name.
	 */
	static fromSchemaError(
		error: S.SchemaError,
		at: { readonly command: string } | { readonly query: string },
		schema: S.Top
	): InputInvalid {
		const [first] = SchemaIssue.makeFormatterStandardSchemaV1()(error.issue).issues
		const path = (first?.path ?? []).map((key) => (typeof key === "number" ? key : String(key)))
		const name = "command" in at ? at.command : at.query
		const where =
			path.length === 0
				? "command" in at
					? "its input"
					: "its parameters"
				: `${"command" in at ? "input field" : "parameter"} "${path.join(".")}"`
		const expected = expectedAt(schema, path)
		const what = expected === undefined ? where : `${where} (${expected})`
		const problem = first?.message ?? error.message
		const message =
			problem === "Missing key" ? `${name}: ${what} is missing` : `${name}: ${what} is invalid: ${problem}`
		return new InputInvalid({ message, path, ...("command" in at ? { command: at.command } : { query: at.query }) })
	}
}

const EXISTING_ID = /^ExistsInStore\((.+)\)$/

/** What the field of `schema` at `path` should be, when it is an id: `an id of a BookAdded event`. */
const expectedAt = (schema: S.Top, path: ReadonlyArray<string | number>): string | undefined => {
	let field: S.Top | undefined = schema
	for (const key of path) field = (field as { readonly fields?: Readonly<Record<string, S.Top>> } | undefined)?.fields?.[key]
	if (field === undefined || field === schema) return undefined
	const identifier = SchemaAST.resolve(field.ast)?.identifier
	const existing = typeof identifier === "string" ? EXISTING_ID.exec(identifier) : null
	// `Id.existing(tag)` names its tags in its identifier; `Id(tag)` is an event id branded by its tag.
	const tags =
		existing !== null
			? existing[1]!.split(" | ")
			: identifier === "EventIdString" && typeof (field as { readonly identifier?: unknown }).identifier === "string"
				? [(field as unknown as { readonly identifier: string }).identifier]
				: undefined
	return tags === undefined ? undefined : `an id of a ${tags.join(" or ")} event`
}

/**
 * `input`, a command's decoded input, encoded with its input schema, as the
 * command's `execute` takes it: what `Commands.run` decodes again when it
 * runs. An input that does not encode (a field of the wrong type) is
 * `InputInvalid`.
 */
export const encodeInput = (
	command: { readonly name: string; readonly inputSchema: S.Top },
	input: unknown
): Effect.Effect<unknown, InputInvalid> =>
	S.encodeUnknownEffect(command.inputSchema as S.Codec<unknown, unknown>)(input).pipe(
		Effect.mapError((error) => InputInvalid.fromSchemaError(error, { command: command.name }, command.inputSchema))
	)

/**
 * `params`, a query's decoded parameters, checked against its parameters'
 * schema: encoded and decoded again, so a cast value is refused as
 * `InputInvalid` naming the query and the parameter.
 */
export const checkParams = (
	query: { readonly name: string; readonly params: S.Top },
	params: unknown
): Effect.Effect<unknown, InputInvalid> => {
	const schema = query.params as S.Codec<unknown, unknown>
	return S.encodeUnknownEffect(schema)(params).pipe(
		Effect.flatMap(S.decodeUnknownEffect(schema)),
		Effect.mapError((error) => InputInvalid.fromSchemaError(error, { query: query.name }, query.params))
	)
}
