/**
 * The `ddl` tagged template (projector runtime plan P0.1; findings F§4.1).
 *
 * A declaration is a literal: interpolation is a type error
 * (`...values: never[]`), so the statement the parser, the lint and the
 * declaration hash see is the one in the source. The text is taken raw, so a
 * backslash in an `E'…'` literal reaches Postgres as written.
 */
import { Brand, Data } from "effect"

export type DdlText = string & Brand.Brand<"DdlText">

export const DdlText = Brand.nominal<DdlText>()

export const ddl = (strings: TemplateStringsArray, ...values: never[]): DdlText =>
	DdlText(String.raw({ raw: strings.raw }, ...values))

/**
 * A declaration's DDL statement does not parse (`SYNTAX`), or is not the
 * `CREATE` its slot takes (`NOT_A_CREATE`). `reason` is the parser's message;
 * `text` the statement.
 */
export class DdlUnparsable extends Data.TaggedError("DdlUnparsable")<{
	readonly kind: "NOT_A_CREATE" | "SYNTAX"
	readonly reason: string
	readonly text: string
}> {}
