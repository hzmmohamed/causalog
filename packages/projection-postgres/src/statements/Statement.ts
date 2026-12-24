/**
 * What every statement renderer shares: the error, the rendered statement, and
 * the table helpers (columns, key, tuple equality, stamp columns).
 *
 * Not exported by any published entry point (DR-15): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 * @module
 */
import { Data, Option, Result } from "effect"
import * as Arr from "effect/Array"
import * as Order from "effect/Order"

import type { SourceColumn } from "../Carriers.js"
import type { ColumnModel, GroupOrder, TableModel } from "../Declaration.js"
import type { Combine, Intent } from "@causalog/projection"
import { SqlText } from "@causalog/projection/internal"

// ============================================================================
// Errors and results
// ============================================================================

export class EmitError extends Data.TaggedError("EmitError")<{
	readonly table: string
	readonly reason:
		| "UNDECLARED_TABLE"
		| "UNKNOWN_COLUMN"
		| "UNDECLARED_GROUP"
		| "GROUP_COLUMN"
		| "KEY_MISMATCH"
		| "UNDO_WITHOUT_LOG"
		| "NO_PRIMARY_KEY"
		| "GROUP_ORDER"
		| "ORDERED_DELETE"
	readonly detail: string
}> {}

export type StatementKind = "delete" | "upsert" | "update" | "undo" | "delta"

export interface Rendered {
	readonly table: Intent.TableName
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

export const checkKey = (model: TableModel, key: Intent.Key): Result.Result<Intent.Key, EmitError> => {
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
				return `${a}.${SqlText.quoteIdent(col)} = ${b}.${SqlText.quoteIdent(col)}`
			})()
		: `(${Arr.map(cols, (c) => `${a}.${SqlText.quoteIdent(c)}`).join(", ")}) = (${Arr.map(
				cols,
				(c) => `${b}.${SqlText.quoteIdent(c)}`
			).join(", ")})`

export const keyColumns = (
	pk: ReadonlyArray<ColumnModel>,
	keys: ReadonlyArray<Intent.Key>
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

/** A group's order: plain last-writer-wins unless the declaration says otherwise. */
export const orderOf = (model: TableModel, group: string): GroupOrder =>
	model.groupOrder?.[group] ?? { wins: "latest", rank: [] }

/** Whether a group is not plain last-writer-wins: it wins earliest, or has a rank. */
export const isOrdered = (order: GroupOrder): boolean => order.wins === "earliest" || order.rank.length > 0

const isTextColumn = (model: TableModel, name: string): boolean =>
	Arr.some(model.columns, (c) => c.name === name && (c.pgType === "text" || c.pgType.startsWith("character varying")))

/**
 * `incoming`'s write of `group` beats `target`'s: a greater stamp, or for an
 * ordered group a greater (`latest`) or lesser (`earliest`) `(rank,
 * stamp)`, text compared by code point. An unwritten target group (its
 * event `''`) loses to any write of an ordered group, as `-infinity` loses to
 * any stamp of a plain one.
 */
export const beatsSql = (model: TableModel, group: string, incoming: string, target: string): string => {
	const [at, event] = stampColumnsOf(model, group)
	const order = orderOf(model, group)
	const tuple = (alias: string) =>
		`(${[
			...Arr.map(order.rank, (c) => `${alias}.${SqlText.quoteIdent(c)}${isTextColumn(model, c) ? ` COLLATE "C"` : ""}`),
			`${alias}.${SqlText.quoteIdent(at)}`,
			`${alias}.${SqlText.quoteIdent(event)} COLLATE "C"`,
		].join(", ")})`
	return isOrdered(order)
		? `(${target}.${SqlText.quoteIdent(event)} = '' OR ${tuple(incoming)} ${order.wins === "earliest" ? "<" : ">"} ${tuple(target)})`
		: `${tuple(incoming)} > ${tuple(target)}`
}

/**
 * Every write of a declared group carries the group's order: its
 * `wins`, and a rank exactly when the group declares rank columns.
 */
export const checkGroupOrder = (
	model: TableModel,
	upserts: ReadonlyArray<Combine.CombinedUpsert>
): Result.Result<void, EmitError> => {
	for (const u of upserts)
		for (const [group, write] of u.groups) {
			if (!Arr.contains(model.lww, group)) continue
			const order = orderOf(model, group)
			const wins = write.wins ?? "latest"
			const ranked = (write.rank?.length ?? 0) > 0
			if (wins !== order.wins || ranked !== order.rank.length > 0)
				return Result.map(
					fail(
						model.name,
						"GROUP_ORDER",
						`${model.name}: a write of group ${group} wins ${wins}${ranked ? " with a rank" : ""}; the group is declared to win ${order.wins}${order.rank.length > 0 ? ` ranked by ${order.rank.join(", ")}` : ""}`
					),
					() => undefined
				)
		}
	return Result.void
}

/** A column's empty value as SQL: its declared default, or `NULL`. */
export const emptySql = (model: TableModel, name: string): string =>
	Option.getOrElse(
		Option.flatMap(
			Arr.findFirst(model.columns, (c) => c.name === name),
			(c) => Option.fromNullishOr(c.default)
		),
		() => "NULL"
	)

/** The columns a stamped group owns (`TableModel.groupColumns`). */
export const groupColumnsOf = (model: TableModel, group: string): ReadonlyArray<string> =>
	model.groupColumns[group] ?? []

/**
 * What a tombstoned upsert writes beyond its sources: the columns of a
 * written stamped group its writes leave out (set to empty when the group
 * wins: the group's value is its winning write, whole), and every stamped
 * group's stamp column, written or not (the touch column is the greatest of
 * them and the creating stamp).
 */
export interface TombstonedPlan {
	readonly omitted: ReadonlyArray<{ readonly group: string; readonly column: string }>
	readonly stamps: ReadonlyArray<{ readonly group: string; readonly at: string; readonly written: boolean }>
}

export interface WrittenGroup {
	readonly group: string
	readonly stamped: boolean
	readonly columns: ReadonlyArray<string>
}

export const tombstonedPlan = (model: TableModel, written: ReadonlyArray<WrittenGroup>): TombstonedPlan => ({
	omitted: Arr.flatMap(
		Arr.filter(written, (w: WrittenGroup) => w.stamped),
		(w: WrittenGroup) =>
			Arr.map(
				Arr.filter(groupColumnsOf(model, w.group), (c) => !Arr.contains(w.columns, c)),
				(column) => ({ group: w.group, column })
			)
	),
	stamps: Arr.map(model.lww, (group) => ({
		group,
		at: stampColumnsOf(model, group)[0],
		written: Arr.some(written, (w) => w.stamped && w.group === group),
	})),
})

export const returning = (cte: string) => `SELECT count(*)::int AS touched, 0 AS missed FROM ${cte}`
