/**
 * `Parse.ts` loaded on first use. The modules on a declaration's path
 * (`Declaration`, `Tombstone`, `Diff`, `Catalog`) reach the parser only
 * through this, so `pgsql-parser` is loaded when a DDL string (or an
 * expression the catalog prints) is parsed, and never for a declaration made
 * with effect-qb (`ParserNotLoaded.test.ts`).
 *
 * Not exported by any published entry point (DR-15): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 */
import { Effect } from "effect"

import type { DdlParseError } from "../../projection/src/Ast.js"
import type * as Parse from "./Parse.js"

/** The parser module, imported once per process on first use. */
export const load: Effect.Effect<typeof Parse> = Effect.runSync(
	Effect.cached(Effect.promise(() => import("./Parse.js")))
)

/** `Parse.normaliseExpression`, loading the parser. */
export const normaliseExpression = (text: string): Effect.Effect<string> =>
	Effect.flatMap(load, (p) => p.normaliseExpression(text))

/** `Parse.parseDeclaration`, loading the parser. */
export const parseDeclaration = (
	text: string
): Effect.Effect<Parse.ParsedStatement, DdlParseError> =>
	Effect.flatMap(load, (p) => p.parseDeclaration(text))

/** `Parse.qualifiedIndex`, loading the parser. */
export const qualifiedIndex = (
	text: string,
	schema: string,
	options: { readonly concurrently: boolean }
): Effect.Effect<string, DdlParseError> =>
	Effect.flatMap(load, (p) => p.qualifiedIndex(text, schema, options))
