/**
 * The parts of `Parse.ts` that do not need the parser: libpg_query's JSON AST
 * walked structurally (`AstNode`), and the parse error. A module that only
 * walks an AST or names `DdlParseError` imports this, so `pgsql-parser` (the
 * WASM grammar) is loaded only when a DDL string is parsed (`ParseLazy.ts`),
 * never for a declaration made with effect-qb (QL06).
 *
 * Not exported by any published entry point (DR-15, T43): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 */
import { Data, Option, pipe } from "effect"
import * as Arr from "effect/Array"

export type AstNode = Readonly<Record<string, unknown>>

export const isNode = (value: unknown): value is AstNode =>
	typeof value === "object" && value !== null && !Array.isArray(value)

export const field = (node: AstNode, key: string): Option.Option<AstNode> =>
	pipe(node[key], Option.liftPredicate(isNode))

export const list = (node: AstNode, key: string): ReadonlyArray<AstNode> => {
	const value: unknown = node[key]
	return Array.isArray(value) ? Arr.filter(value, isNode) : []
}

export const str = (node: AstNode, key: string): Option.Option<string> =>
	Option.liftPredicate(node[key], (v): v is string => typeof v === "string")

/** `{ String: { sval } }` nodes, as found in name lists. */
export const svals = (nodes: ReadonlyArray<AstNode>): ReadonlyArray<string> =>
	Arr.flatMap(nodes, (n) =>
		pipe(
			field(n, "String"),
			Option.flatMap((s) => str(s, "sval")),
			Option.toArray
		)
	)

/** The single key of a `{ Kind: body }` node. */
export const unwrap = (node: AstNode): Option.Option<readonly [string, AstNode]> =>
	pipe(
		Arr.head(Object.entries(node)),
		Option.flatMap(([kind, body]) =>
			isNode(body) ? Option.some([kind, body] as const) : Option.none()
		)
	)

export class DdlParseError extends Data.TaggedError("DdlParseError")<{
	readonly kind: "NOT_A_CREATE" | "SYNTAX"
	readonly reason: string
	readonly text: string
}> {}
