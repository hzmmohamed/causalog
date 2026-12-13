/**
 * What every statement renderer shares: the error, the rendered statement, and
 * the table helpers (columns, key, tuple equality, stamp columns).
 *
 * Not exported by any published entry point (DR-15, T43): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 * @module
 */
import { Data, Result } from "effect"
import * as Arr from "effect/Array"
import * as Order from "effect/Order"

import type { SourceColumn } from "../Carriers.js"
import type { ColumnModel, TableModel } from "../Declaration.js"
import type { Key, TableName } from "../Intent.js"
import { quoteIdent } from "../SqlText.js"

// ============================================================================
// Errors and results
// ============================================================================

export class EmitError extends Data.TaggedError("EmitError")<{
	readonly table: string
	readonly reason:
		| "UNDECLARED_TABLE"
		| "UNKNOWN_COLUMN"
		| "UNDECLARED_GROUP"
		| "KEY_MISMATCH"
		| "UNDO_WITHOUT_LOG"
		| "NO_PRIMARY_KEY"
	readonly detail: string
}> {}

export type StatementKind = "delete" | "upsert" | "update" | "undo" | "delta"

export interface Rendered {
	readonly table: TableName
	readonly kind: StatementKind
	readonly text: string
	readonly params: ReadonlyArray<unknown>
	/** Rows sent (keys, or `(event, key)` pairs for a logged delta or an undo). */
	readonly rows: number
}


// ============================================================================
// Table helpers
// ============================================================================

export const fail = (table: string, reason: EmitError["reason"], detail: string) =>
	Result.fail(new EmitError({ table, reason, detail }))

export const columnOf = (model: TableModel, name: string): Result.Result<ColumnModel, EmitError> =>
	Result.fromOption(
		Arr.findFirst(model.columns, (c) => c.name === name),
		() =>
			new EmitError({
				table: model.name,
				reason: "UNKNOWN_COLUMN",
				detail: `column ${name} is not declared on ${model.name}`,
			})
	)

export const columnsOf = (model: TableModel, names: ReadonlyArray<string>) =>
	Result.all(Arr.map(names, (n) => columnOf(model, n)))

export const primaryKey = (model: TableModel): Result.Result<ReadonlyArray<ColumnModel>, EmitError> =>
	model.primaryKey.length === 0
		? fail(model.name, "NO_PRIMARY_KEY", `${model.name} declares no primary key`)
		: columnsOf(model, model.primaryKey)

export const checkKey = (model: TableModel, key: Key): Result.Result<Key, EmitError> => {
	const sorted = (xs: ReadonlyArray<string>) => Arr.sort(xs, Order.String).join(",")
	return sorted(Object.keys(key)) === sorted(model.primaryKey)
		? Result.succeed(key)
		: fail(
				model.name,
				"KEY_MISMATCH",
				`key (${Object.keys(key).join(", ")}) is not the primary key (${model.primaryKey.join(", ")})`
			)
}

export const tupleEq = (a: string, b: string, cols: ReadonlyArray<string>) =>
	Arr.isReadonlyArrayNonEmpty(cols) && cols.length === 1
		? (() => {
				const col = Arr.headNonEmpty(cols)
				return `${a}.${quoteIdent(col)} = ${b}.${quoteIdent(col)}`
			})()
		: `(${Arr.map(cols, (c) => `${a}.${quoteIdent(c)}`).join(", ")}) = (${Arr.map(
				cols,
				(c) => `${b}.${quoteIdent(c)}`
			).join(", ")})`

export const keyColumns = (
	pk: ReadonlyArray<ColumnModel>,
	keys: ReadonlyArray<Key>
): ReadonlyArray<SourceColumn> =>
	Arr.map(pk, (c) => ({
		name: c.name,
		pgType: c.pgType,
		values: Arr.map(keys, (k) => k[c.name]),
	}))

/** A group's stamp columns: declared ones, else `<g>_at`, `<g>_event`. */
export const stampColumnsOf = (model: TableModel, group: string): readonly [string, string] => {
	const stamp = model.stamps[group]
	return stamp === undefined ? [`${group}_at`, `${group}_event`] : [stamp.at, stamp.event]
}

/** The count of a CTE's rows as `touched`, with no misses. */
export const returning = (cte: string) => `SELECT count(*)::int AS touched, 0 AS missed FROM ${cte}`
