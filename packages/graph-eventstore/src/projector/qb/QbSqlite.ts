/**
 * An effect-qb projector table rendered for SQLite (QL06), from the same
 * declaration the Postgres path reads. The emitter has no SQLite path yet
 * (C10a owns the SQLite projection target, with its own answer for
 * tombstones and the row view), so this renders the two statements a
 * last-writer-wins table needs, through effect-qb's SQLite renderer, and the
 * tests run them on SQLite as statements:
 *
 * - {@link createTable}: the declared table plus the LWW stamp columns the
 *   model adds (the plain shape: no stored table, no hidden columns);
 * - {@link upsert}: a multi-row `INSERT … VALUES … ON CONFLICT (key) DO
 *   UPDATE SET <group's columns and stamp> WHERE <incoming stamp is newer>`,
 *   the stamp compared as a row value `(at, event)`; SQLite compares text by
 *   bytes, as `COLLATE "C"` does on Postgres, and stamps are ISO-8601 UTC
 *   text, which sorts as time.
 *
 * @internal
 * @module
 */
import { Column, Fragment, Query, Type } from "effect-qb"
import * as Sqlite from "effect-qb/sqlite"
import type { DateTime } from "effect"
import * as Schema from "effect/Schema"
import * as Arr from "effect/Array"

import type { TableModel } from "../Declaration.js"
import { derive, nameOf, timestamptz } from "./QbTable.js"
import type { AnyTable } from "./QbTable.js"

const renderer = Sqlite.Renderer.make()

/** The table as SQLite stores it: the declared columns, then the stamp columns the model adds. */
export const tableOf = (table: AnyTable, model: TableModel): AnyTable =>
	derive(table, nameOf(table), {
		relax: false,
		extra: Object.fromEntries(
			Arr.flatMap(model.addedColumns, (name) => {
				const column = Arr.findFirst(model.columns, (c) => c.name === name)
				if (column._tag === "None") return []
				return [
					[
						name,
						column.value.pgType === "timestamp with time zone" ? timestamptz() : Column.text(),
					] as const,
				]
			})
		),
	})

/** `CREATE TABLE` for SQLite. */
export const createTable = (table: AnyTable, model: TableModel): string =>
	renderer.render(
		Query.createTable(
			tableOf(table, model) as Parameters<typeof Query.createTable>[0]
		) as unknown as Parameters<typeof renderer.render>[0]
	).sql

/** One row of an LWW write: the key, the group's columns, the insert-only columns, the stamp. */
export interface LwwRow {
	readonly key: Readonly<Record<string, unknown>>
	readonly set: Readonly<Record<string, unknown>>
	readonly insert?: Readonly<Record<string, unknown>>
	readonly stamp: { readonly at: DateTime.Utc; readonly event: string }
}

const fragment = (strings: ReadonlyArray<string>, ...values: ReadonlyArray<unknown>): unknown =>
	(
		Fragment.expression({
			dbType: Type.boolean(),
			schema: Schema.Unknown,
			nullability: "maybe",
		} as never) as unknown as (s: TemplateStringsArray, ...v: ReadonlyArray<unknown>) => unknown
	)(Object.assign([...strings], { raw: [...strings] }), ...values)

/**
 * An LWW upsert of one group for SQLite: every row inserts its key, the
 * group's columns and stamp, and its insert-only columns; on conflict the
 * group's columns and stamp are written when the incoming stamp is newer.
 * Rows share one shape (the first row's columns).
 */
export const upsert = (
	table: AnyTable,
	model: TableModel,
	group: string,
	rows: readonly [LwwRow, ...ReadonlyArray<LwwRow>]
): { readonly sql: string; readonly params: ReadonlyArray<unknown> } => {
	const target = tableOf(table, model) as unknown as Readonly<Record<string, unknown>>
	const stamp = model.stamps[group] ?? { at: `${group}_at`, event: `${group}_event` }
	const first = rows[0]
	const setColumns = [...Object.keys(first.set), stamp.at, stamp.event]
	const values = Arr.map(rows, (r) => ({
		...r.key,
		...r.insert,
		...r.set,
		[stamp.at]: r.stamp.at,
		[stamp.event]: r.stamp.event,
	}))
	const excluded = (c: string) => Query.excluded(target[c] as Parameters<typeof Query.excluded>[0])
	const newer = fragment(
		["(", ", ", ") > (", ", ", ")"],
		excluded(stamp.at),
		excluded(stamp.event),
		target[stamp.at],
		target[stamp.event]
	)
	const plan = (
		Query.insert as (t: unknown) => { readonly pipe: (...fs: ReadonlyArray<unknown>) => unknown }
	)(target).pipe(
		(Query.from as (s: unknown) => unknown)((Query.values as (r: unknown) => unknown)(values)),
		(Query.onConflict as (t: unknown, o: unknown) => unknown)(model.primaryKey, {
			update: Object.fromEntries(Arr.map(setColumns, (c) => [c, excluded(c)])),
			where: newer,
		})
	)
	const rendered = renderer.render(plan as Parameters<typeof renderer.render>[0])
	return { sql: rendered.sql, params: rendered.params }
}
