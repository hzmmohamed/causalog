/**
 * SQL text helpers: the one home for quoting identifiers and literals in
 * statement text the projector builds by hand. Every other module imports
 * these instead of keeping a copy. Imports nothing from the projector, so
 * any module may use it without a cycle.
 *
 * Not exported by any published entry point (DR-15, T43): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 * @module
 */

/** An identifier, double-quoted, with `"` doubled: `a"b` → `"a""b"`. */
export const quoteIdent = (name: string): string => `"${name.replaceAll('"', '""')}"`

/** A schema-qualified name: `"schema"."name"`. */
export const qualified = (schema: string, name: string): string =>
	`${quoteIdent(schema)}.${quoteIdent(name)}`

/** A standard string literal, with `'` doubled: `it's` → `'it''s'`. */
export const literal = (text: string): string => `'${text.replaceAll("'", "''")}'`

/** A comment text as an `E'…'` literal: backslashes, quotes and newlines escaped. */
export const commentLiteral = (text: string): string =>
	`E'${text.replaceAll("\\", "\\\\").replaceAll("'", "''").replaceAll("\n", "\\n")}'`

/** One element of a Postgres array literal: quoted with `"` and `\` escaped, or `NULL`. */
const arrayElement = (value: unknown): string =>
	value === null ? "NULL" : `"${String(value).replace(/["\\]/g, (c) => `\\${c}`)}"`

/**
 * A Postgres array literal (`{"a","b",NULL}`): every element quoted, so
 * delimiters, whitespace and the string `"NULL"` stay as they are.
 */
export const arrayLiteral = (elements: ReadonlyArray<unknown>): string =>
	`{${elements.map(arrayElement).join(",")}}`
