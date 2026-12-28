/**
 * Reducers as one statement on Postgres (`docs/architecture/reducers.md` §4): the store's
 * `ReducerSql`. A {@link ReducerStatement} planned by the core is rendered over the events table, the sources'
 * WHERE from the store's own filter compiler, so the lineage probe and the role-path containment use the
 * indexes they always use:
 *
 *     SELECT [<key> AS k,] <aggregate> AS c0, … FROM <table> e WHERE <sources> [AND <key> IS NOT NULL] [GROUP BY 1]
 *
 * Each aggregate is filtered to its tag, to a non-null selected value and, for `exclude`, to candidates no
 * revoker in the sources names (`NOT EXISTS` over the same WHERE). Strings order by code point (`COLLATE "C"`).
 * Selected values come back as their stored JSON, as text; the core decodes them.
 */
import { storageFailureOf } from "causalog/store/authoring"
import { Effect } from "effect"
import { sequenceBounds } from "causalog/internal"
import { type StorageFailure } from "causalog"
import type { FilterExpr } from "causalog/store"
import type { Registry } from "causalog"
import type { ReducerSql, ReducerStatement } from "causalog/store/authoring"

type ReducerColumn = ReducerStatement["columns"][number]
type ReducerSelect = NonNullable<ReducerColumn["select"]>

import { describeSqlError } from "./SqlErrors.js"

import type { SqlClient, Statement } from "effect/sql"
import type { PostgresFilterCompiler } from "./FilterSql.js"

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/
const STEP = /^(\[[A-Za-z_][A-Za-z0-9_]*\]|[A-Za-z_][A-Za-z0-9_]*)$/

/** A field or backlink key as a literal SQL string (`'key'`); keys are identifiers, checked again here. */
const keyLiteral = (key: string): string => {
	if (!IDENTIFIER.test(key)) throw new TypeError(`ReducerSql: "${key}" is not an identifier`)
	return `'${key}'`
}

/** `ReducerSql` for a Postgres store's table. */
export const makePostgresReducerSql = (
	sql: SqlClient.SqlClient,
	table: string,
	compileFilter: PostgresFilterCompiler["compileFilter"],
	instanceId: string
): ReducerSql["Service"] => {
	const lit = (text: string) => sql.literal(text)

	/** The selected value as `jsonb`, `NULL` when absent or JSON `null`. */
	const enc = (select: ReducerSelect): string => {
		switch (select.source) {
			case "id":
				return "to_jsonb(e.id)"
			case "occurredAt":
				return "to_jsonb(e.occurred_at)"
			case "payload":
				return `NULLIF(e.payload -> ${keyLiteral(select.key!)}, 'null'::jsonb)`
			case "parents":
				return `NULLIF(e.backlinks -> ${keyLiteral(select.key!)}, 'null'::jsonb)`
		}
	}

	/** The selected value's sort expression (§3.3): numbers numerically, strings by code point. */
	const ord = (select: ReducerSelect): string => {
		switch (select.source) {
			case "id":
				return `e.id COLLATE "C"`
			case "occurredAt":
				return "e.occurred_at"
			case "parents":
				return `(e.backlinks ->> ${keyLiteral(select.key!)}) COLLATE "C"`
			case "payload": {
				const text = `(e.payload ->> ${keyLiteral(select.key!)})`
				return select.kind === "number"
					? `${text}::numeric`
					: select.kind === "boolean"
						? `${text}::boolean`
						: `${text} COLLATE "C"`
			}
		}
	}

	const STAMP_ASC = `e.occurred_at ASC, e.id COLLATE "C" ASC`
	const STAMP_DESC = `e.occurred_at DESC, e.id COLLATE "C" DESC`

	return {
		dialect: "postgres",
		table,
		client: sql,
		answer: (statement: ReducerStatement, sources: FilterExpr<Registry.Any, string>, bounds) =>
			Effect.gen(function* () {
				const { to } = yield* Effect.fromResult(sequenceBounds(bounds, instanceId))
				const where = () => compileFilter(sources, { to })

				/** The FILTER condition of a column: its tag, a non-null value, no revoker. */
				const condition = (column: ReducerColumn): Statement.Fragment => {
					const parts: Array<Statement.Fragment> = []
					if (column.tag !== undefined) parts.push(sql`e.tag = ${column.tag}`)
					if (column.select !== undefined) parts.push(lit(`${enc(column.select)} IS NOT NULL`))
					if (column.exclude !== undefined)
						parts.push(
							sql`NOT EXISTS (SELECT 1 FROM ${sql(table)} r WHERE r.tag = ${column.exclude.revoker} AND r.backlinks ->> ${lit(keyLiteral(column.exclude.via))} = e.id AND ${where()})`
						)
					return parts.length === 0
						? sql`true`
						: parts.slice(1).reduce((acc, part) => sql`${acc} AND ${part}`, parts[0]!)
				}

				const aggregate = (column: ReducerColumn): Statement.Fragment => {
					const f = condition(column)
					const select = column.select
					switch (column.op) {
						case "exists":
						case "count":
							return sql`count(*) FILTER (WHERE ${f})`
						case "sum":
							return sql`COALESCE(sum(${lit(ord(select!))}) FILTER (WHERE ${f}), 0)::text`
						case "nonInteger":
							return sql`count(*) FILTER (WHERE ${f} AND ${lit(`${ord(select!)} <> trunc(${ord(select!)})`)})`
						case "min":
							return sql`((array_agg(${lit(enc(select!))} ORDER BY ${lit(`${ord(select!)} ASC, ${STAMP_ASC}`)}) FILTER (WHERE ${f}))[1])::text`
						case "max":
							return sql`((array_agg(${lit(enc(select!))} ORDER BY ${lit(`${ord(select!)} DESC, ${STAMP_DESC}`)}) FILTER (WHERE ${f}))[1])::text`
						case "latest":
							return sql`((array_agg(${lit(enc(select!))} ORDER BY ${lit(STAMP_DESC)}) FILTER (WHERE ${f}))[1])::text`
						case "first":
							return sql`((array_agg(${lit(enc(select!))} ORDER BY ${lit(STAMP_ASC)}) FILTER (WHERE ${f}))[1])::text`
						case "set":
							return sql`COALESCE(jsonb_agg(DISTINCT ${lit(enc(select!))}) FILTER (WHERE ${f}), '[]'::jsonb)::text`
					}
				}

				const columns = statement.columns.map(
					(column) => sql`${aggregate(column)} AS ${lit(`"${column.name}"`)}`
				)
				const list = columns.slice(1).reduce((acc, c) => sql`${acc}, ${c}`, columns[0] ?? sql`1`)

				let query: Statement.Statement<Record<string, unknown>>
				if (statement.key === undefined) {
					query = sql`SELECT ${list} FROM ${sql(table)} e WHERE ${where()}`
				} else {
					const arms = statement.key.arms.map(({ tag, paths }) => {
						const reads = paths.map((steps) => {
							if (!steps.every((s) => STEP.test(s) || s === "_id")) throw new TypeError("ReducerSql: a bad key path")
							return `e.backlink_paths #>> '{${steps.map((s) => `"${s}"`).join(",")}}'`
						})
						return sql`WHEN ${tag} THEN ${lit(reads.length === 1 ? reads[0]! : `COALESCE(${reads.join(", ")})`)}`
					})
					const cases = arms.slice(1).reduce((acc, a) => sql`${acc} ${a}`, arms[0]!)
					const key = sql`(CASE e.tag ${cases} END)`
					query = sql`SELECT ${key} AS k, ${list} FROM ${sql(table)} e WHERE ${where()} AND ${key} IS NOT NULL GROUP BY 1`
				}
				return yield* query.pipe(
					Effect.mapError((e) => storageFailureOf(e, describeSqlError(e)))
				)
			}).pipe(Effect.withSpan("causalog.postgres.reducers")),
	}
}
