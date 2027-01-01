/**
 * Reducers as one statement on SQLite (`docs/architecture/reducers.md` §4): the store's `ReducerSql`.
 * A {@link ReducerStatement} planned by the core is rendered over the events table, the sources' WHERE from the
 * store's own filter compiler:
 *
 *     SELECT [<key> AS k,] <aggregate> AS c0, … FROM <table> e WHERE <sources> [AND <key> IS NOT NULL] [GROUP BY 1]
 *
 * Ordered aggregates (`json_group_array(… ORDER BY …)`) need SQLite 3.44 or later; Node's `node:sqlite` ships
 * 3.54. Text compares by byte (`BINARY`), which for UTF-8 is code-point order (§3.3). Selected values come back as
 * their stored JSON, as text (`->` keeps a JSON `true` a boolean); the core decodes them.
 */
import { storageFailureOf } from "causalog/store/authoring"
import { Effect } from "effect"
import { type StorageFailure } from "causalog"
import { sequenceBounds } from "causalog/internal"
import type { FilterExpr } from "causalog/store"
import type { Registry } from "causalog"
import type { ReducerSql, ReducerStatement } from "causalog/store/authoring"

type ReducerColumn = ReducerStatement["columns"][number]
type ReducerSelect = NonNullable<ReducerColumn["select"]>

import type * as SqlClient from "effect/sql/SqlClient"
import { fitStatement } from "./FilterSql.js"
import type { SqliteFilterCompiler, SqlWithParams } from "./FilterSql.js"

type Param = SqlWithParams["params"][number]

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/

/** The JSON path of a top-level key, as `json_extract` takes it. */
const keyPath = (key: string): string => {
	if (!IDENTIFIER.test(key)) throw new TypeError(`ReducerSql: "${key}" is not an identifier`)
	return `$."${key}"`
}

const fragment = (sql: string, ...params: ReadonlyArray<Param>): SqlWithParams => ({ sql, params })

/** Joins fragments with `separator`, their parameters in order. */
const joined = (parts: ReadonlyArray<SqlWithParams>, separator: string): SqlWithParams => ({
	sql: parts.map((p) => p.sql).join(separator),
	params: parts.flatMap((p) => p.params),
})

/** `ReducerSql` for a SQLite store's table. */
export const makeSqliteReducerSql = (
	sql: SqlClient.SqlClient,
	table: string,
	compileFilter: SqliteFilterCompiler["compileFilter"],
	instanceId: string,
	maxBound: number
): ReducerSql["Service"] => {
	/** The selected value as JSON text (`->` keeps JSON types). */
	const enc = (select: ReducerSelect): SqlWithParams => {
		switch (select.source) {
			case "id":
				return fragment("json_quote(e.id)")
			case "occurredAt":
				return fragment("json_quote(e.occurred_at)")
			case "payload":
				return fragment("(e.payload -> ?)", keyPath(select.key!))
			case "parents":
				return fragment("(e.backlinks -> ?)", keyPath(select.key!))
		}
	}

	/** The selected value as a SQL value: its sort expression, and `NULL` when absent or JSON `null`. */
	const ord = (select: ReducerSelect): SqlWithParams => {
		switch (select.source) {
			case "id":
				return fragment("e.id")
			case "occurredAt":
				return fragment("e.occurred_at")
			case "payload":
				return fragment("json_extract(e.payload, ?)", keyPath(select.key!))
			case "parents":
				return fragment("json_extract(e.backlinks, ?)", keyPath(select.key!))
		}
	}

	const STAMP_ASC = "e.occurred_at ASC, e.id ASC"
	const STAMP_DESC = "e.occurred_at DESC, e.id DESC"

	return {
		dialect: "sqlite",
		table,
		client: sql,
		answer: (statement: ReducerStatement, sources: FilterExpr<Registry.Any, string>, bounds) =>
			Effect.gen(function* () {
				const { to } = yield* Effect.fromResult(sequenceBounds(bounds, instanceId))
				const where = () => compileFilter(sources, to === undefined ? {} : { to })

				/** The FILTER condition of a column: its tag, a non-null value, no revoker. */
				const condition = (column: ReducerColumn): SqlWithParams => {
					const parts: Array<SqlWithParams> = []
					if (column.tag !== undefined) parts.push(fragment("e.tag = ?", column.tag))
					if (column.select !== undefined) {
						const v = ord(column.select)
						parts.push({ sql: `${v.sql} IS NOT NULL`, params: v.params })
					}
					if (column.exclude !== undefined) {
						const w = where()
						parts.push({
							sql: `NOT EXISTS (SELECT 1 FROM ${table} r WHERE r.tag = ? AND json_extract(r.backlinks, ?) = e.id AND ${w.sql})`,
							params: [column.exclude.revoker, keyPath(column.exclude.via), ...w.params],
						})
					}
					return parts.length === 0 ? fragment("1") : joined(parts, " AND ")
				}

				const aggregate = (column: ReducerColumn): SqlWithParams => {
					const f = condition(column)
					const filter = (text: string, before: ReadonlyArray<Param> = []): SqlWithParams => ({
						sql: `${text} FILTER (WHERE ${f.sql})`,
						params: [...before, ...f.params],
					})
					const select = column.select!
					switch (column.op) {
						case "exists":
						case "count":
							return filter("count(*)")
						case "sum": {
							const v = ord(select)
							const inner = filter(`sum(${v.sql})`, v.params)
							return { sql: `COALESCE(${inner.sql}, 0)`, params: inner.params }
						}
						case "nonInteger": {
							const v = ord(select)
							return {
								sql: `count(*) FILTER (WHERE ${f.sql} AND ${v.sql} <> CAST(${v.sql} AS INTEGER))`,
								params: [...f.params, ...v.params, ...v.params],
							}
						}
						case "min":
						case "max": {
							const e = enc(select)
							const v = ord(select)
							const dir = column.op === "min" ? "ASC" : "DESC"
							const stamp = column.op === "min" ? STAMP_ASC : STAMP_DESC
							const inner = filter(`json_group_array(${e.sql} ORDER BY ${v.sql} ${dir}, ${stamp})`, [...e.params, ...v.params])
							return { sql: `(${inner.sql}) -> '$[0]'`, params: inner.params }
						}
						case "latest":
						case "first": {
							const e = enc(select)
							const inner = filter(
								`json_group_array(${e.sql} ORDER BY ${column.op === "latest" ? STAMP_DESC : STAMP_ASC})`,
								e.params
							)
							return { sql: `(${inner.sql}) -> '$[0]'`, params: inner.params }
						}
						case "set": {
							const e = enc(select)
							return filter(`json_group_array(DISTINCT ${e.sql})`, e.params)
						}
					}
				}

				const list = joined(
					statement.columns.map((column) => {
						const a = aggregate(column)
						return { sql: `${a.sql} AS "${column.name}"`, params: a.params }
					}),
					", "
				)
				const w = where()
				let query: SqlWithParams
				if (statement.key === undefined) {
					query = { sql: `SELECT ${list.sql} FROM ${table} e WHERE ${w.sql}`, params: [...list.params, ...w.params] }
				} else {
					const arms = joined(
						statement.key.arms.map(({ tag, paths }) => {
							const reads = paths.map((steps) => `$${steps.map((s) => `."${s.replaceAll('"', "")}"`).join("")}`)
							const read =
								reads.length === 1
									? "json_extract(e.backlink_paths, ?)"
									: `COALESCE(${reads.map(() => "json_extract(e.backlink_paths, ?)").join(", ")})`
							return { sql: `WHEN ? THEN ${read}`, params: [tag, ...reads] }
						}),
						" "
					)
					const key = { sql: `(CASE e.tag ${arms.sql} END)`, params: arms.params }
					query = {
						sql: `SELECT ${key.sql} AS k, ${list.sql} FROM ${table} e WHERE ${w.sql} AND ${key.sql} IS NOT NULL GROUP BY 1`,
						params: [...key.params, ...list.params, ...w.params, ...key.params],
					}
				}
				const fitted = fitStatement(query, maxBound)
				return yield* sql
					.unsafe<Record<string, unknown>>(fitted.sql, fitted.params)
					.pipe(Effect.mapError((e) => storageFailureOf(e)))
			}).pipe(Effect.withSpan("causalog.sqlite.reducers")),
	}
}
