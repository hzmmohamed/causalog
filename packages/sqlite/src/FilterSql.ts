/**
 * The SQLite store's one filter compiler: `query`,
 * `queryEncoded`, `count` and the conflict check build their WHERE
 * clause here, following the reference matcher (`FilterMatch.ts`, contract
 * rule 3):
 *
 * - a leaf is its own tag, window, ids, payload predicate and lineage, AND-ed;
 * - `or` is OR, `and` is AND over its parts (an empty `or` matches nothing, an
 *   empty `and` everything); nothing is pooled across leaves (B2, B38);
 * - a lineage condition is an ancestor id in `flat_ids` and, when it names a
 *   role path (`via`, DR-06), that id at the end of the path in the stored
 *   `backlink_paths` (layout 4).
 *
 * Every id, tag, bound, JSON path and literal is a bound parameter. Not part of
 * the public surface.
 */
import { DateTime } from "effect"
import * as JsonLogic from "json-logic-effect/JsonLogic"
import type { FieldTypeMap } from "json-logic-effect"

import { backlinkTargets, isUnionBacklink } from "causalog/store/authoring"
import type { FilterExpr, LineageEventFilter } from "causalog/store"
import type { Registry } from "causalog"
import { lineageConditions } from "causalog/internal"
import type { LineageCondition } from "causalog/internal"


/**
 * A SQL text fragment and the values its `?` placeholders bind, in order.
 * SQLite's `?` has no numbering, so fragments join by joining their text and
 * concatenating their params in the same order.
 */
export interface SqlWithParams {
	readonly sql: string
	readonly params: ReadonlyArray<string | number | boolean | null>
}

/** Sequence bounds of a read or a check, both inclusive. */
export interface SequenceBounds {
	readonly from?: number
	readonly to?: number
}

const TRUE: SqlWithParams = { sql: "1", params: [] }
const FALSE: SqlWithParams = { sql: "0", params: [] }

/** `?, ?, …` for each value. */
export const placeholders = (values: ReadonlyArray<unknown>): string =>
	values.map(() => "?").join(", ")

/**
 * The most parts joined at one level of parentheses. SQLite nests `a OR b OR c …` one level deeper per part, and a
 * Durable Object refuses an expression over 100 levels deep, so a longer join is split into groups of this many. The
 * planner flattens the groups again, so a read uses the same indexes.
 */
const MAX_JOINED = 32

const join = (parts: ReadonlyArray<SqlWithParams>, operator: "AND" | "OR"): SqlWithParams => {
	if (parts.length === 0) return operator === "AND" ? TRUE : FALSE
	if (parts.length === 1) return parts[0]!
	if (parts.length > MAX_JOINED) {
		const size = Math.ceil(parts.length / Math.ceil(parts.length / MAX_JOINED))
		const groups: Array<SqlWithParams> = []
		for (let i = 0; i < parts.length; i += size) groups.push(join(parts.slice(i, i + size), operator))
		return join(groups, operator)
	}
	return {
		sql: `(${parts.map((p) => `(${p.sql})`).join(` ${operator} `)})`,
		params: parts.flatMap((p) => p.params),
	}
}

/** Every part, AND-ed; true for none. */
export const allOf = (parts: ReadonlyArray<SqlWithParams>): SqlWithParams => join(parts, "AND")

/** Any part, OR-ed; false for none. */
export const anyOf = (parts: ReadonlyArray<SqlWithParams>): SqlWithParams => join(parts, "OR")

/** `(?, ?, …)` after `IN`, with nothing else in the parentheses. */
const IN_LIST = /^\(\s*\?(?:\s*,\s*\?)*\s*\)/
const AFTER_IN = /\bIN\s*$/i

/**
 * `statement` as it is when it binds at most `maxBound` parameters. Otherwise the same statement binding one: a JSON
 * array of the values, each `?` read from it with `json_extract` and each `IN (?, …)` list with `json_each`. So a
 * statement stays within a Durable Object's 100 parameters whatever its filter holds. Its text grows by about 24
 * bytes per value (`json_extract(?1, '$[i]')`) and about 40 per `IN` list, not per entry. Text in quotes is left
 * as it is.
 */
export const fitStatement = (statement: SqlWithParams, maxBound: number): SqlWithParams => {
	if (statement.params.length <= maxBound) return statement
	const { sql, params } = statement
	const values: Array<unknown> = []
	let next = 0
	let out = ""
	let i = 0
	while (i < sql.length) {
		const ch = sql[i]!
		if (ch === "'" || ch === '"') {
			const end = sql.indexOf(ch, i + 1)
			const stop = end === -1 ? sql.length : end + 1
			out += sql.slice(i, stop)
			i = stop
			continue
		}
		if (ch === "(" && AFTER_IN.test(out.slice(-16))) {
			const list = IN_LIST.exec(sql.slice(i))
			if (list !== null) {
				const count = list[0].split("?").length - 1
				out += `(SELECT value FROM json_each(?1, '$[${values.length}]'))`
				values.push(params.slice(next, next + count))
				next += count
				i += list[0].length
				continue
			}
		}
		if (ch === "?") {
			out += `json_extract(?1, '$[${values.length}]')`
			values.push(params[next++])
			i += 1
			continue
		}
		out += ch
		i += 1
	}
	return { sql: out, params: [JSON.stringify(values)] }
}

/** A JSON path step, quoted for SQLite's `json_extract`. */
const step = (key: string): string => `."${key}"`

/**
 * The `backlink_paths` JSON paths at which a role path from `tag` ends in an
 * `_id`: one per union member met on the way (a union backlink's entry is
 * keyed `[Tag]`, `backlinkPathEntry`). A key the registry does not know is
 * taken as a plain backlink.
 */
export const rolePathJsonPaths = (
	registry: Registry.Any,
	tag: string,
	via: ReadonlyArray<string>
): ReadonlyArray<string> => {
	type Step = { readonly tag: string | undefined; readonly path: string }
	let frontier: ReadonlyArray<Step> = [{ tag, path: "$" }]
	for (const key of via) {
		frontier = frontier.flatMap(({ tag: current, path }): ReadonlyArray<Step> => {
			const definition: unknown =
				current === undefined ? undefined : registry.events?.[current]?.backlinks?.[key]
			const targets = backlinkTargets(definition)
			if (definition === undefined || targets.length === 0)
				return [{ tag: undefined, path: `${path}${step(key)}` }]
			return isUnionBacklink(definition)
				? targets.map((t) => ({ tag: t, path: `${path}${step(key)}${step(`[${t}]`)}` }))
				: targets.map((t) => ({ tag: t, path: `${path}${step(key)}` }))
		})
	}
	return [...new Set(frontier.map(({ path }) => `${path}${step("_id")}`))]
}

/**
 * Compiles filter expressions for one store's registry. Payload schemas are
 * introspected once per tag, not once per filter per query.
 */
export const makeSqliteFilterCompiler = (registry: Registry.Any) => {
	const fieldTypes = new Map<string, FieldTypeMap>()
	const fieldTypesOf = (tag: string) => {
		let types = fieldTypes.get(tag)
		if (types === undefined) {
			types = JsonLogic.introspect(registry.events[tag]!.payload)
			fieldTypes.set(tag, types)
		}
		return types
	}

	const payloadCondition = (leaf: LineageEventFilter<Registry.Any, string>): SqlWithParams =>
		leaf.payloadPredicate === true
			? TRUE
			: JsonLogic.compileFragment(
					JsonLogic.toSqlite(leaf.payloadPredicate, { fields: fieldTypesOf(leaf.eventTag), column: "payload" }),
					"sqlite"
				)

	/**
	 * `occurred_at` is `DateTime.formatIso` text, fixed-width UTC, so text
	 * comparison orders it; `from` inclusive, `to` exclusive (`windowContains`).
	 */
	const windowCondition = (
		leaf: LineageEventFilter<Registry.Any, string>
	): ReadonlyArray<SqlWithParams> => [
		...(leaf.occurredAt?.from === undefined
			? []
			: [{ sql: "occurred_at >= ?", params: [DateTime.formatIso(leaf.occurredAt.from)] }]),
		...(leaf.occurredAt?.to === undefined
			? []
			: [{ sql: "occurred_at < ?", params: [DateTime.formatIso(leaf.occurredAt.to)] }]),
	]

	const idsCondition = (ids: ReadonlyArray<string> | undefined): ReadonlyArray<SqlWithParams> =>
		ids === undefined
			? []
			: ids.length === 0
				? [FALSE]
				: [{ sql: `id IN (${placeholders(ids)})`, params: ids }]

	const lineageCondition = (tag: string, c: LineageCondition): SqlWithParams =>
		allOf([
			{ sql: "EXISTS (SELECT 1 FROM json_each(flat_ids) WHERE value = ?)", params: [c.id] },
			...(c.via === undefined
				? []
				: [
						anyOf(
							rolePathJsonPaths(registry, tag, c.via).map((path) => ({
								sql: "json_extract(backlink_paths, ?) = ?",
								params: [path, c.id],
							}))
						),
					]),
		])

	const leafCondition = (leaf: LineageEventFilter<Registry.Any, string>): SqlWithParams =>
		allOf([
			{ sql: "tag = ?", params: [leaf.eventTag] },
			...windowCondition(leaf),
			...idsCondition(leaf.ids),
			...lineageConditions(leaf.lineage as never).map((c) => lineageCondition(leaf.eventTag, c)),
			payloadCondition(leaf),
		].filter((p) => p !== TRUE))

	const exprCondition = (expr: FilterExpr<Registry.Any, string>): SqlWithParams =>
		expr._tag === "LineageEventFilter"
			? leafCondition(expr)
			: expr._tag === "FilterOr"
				? anyOf(expr.filters.map(exprCondition))
				: allOf(expr.filters.map(exprCondition))

	/**
	 * The WHERE condition of `expr` within `bounds`. Several expressions (a
	 * context's pinned reads) are one `Filter.or` of them.
	 */
	const compileFilter = (
		expr: FilterExpr<Registry.Any, string>,
		bounds: SequenceBounds = {}
	): SqlWithParams => {
		const condition = allOf([
			exprCondition(expr),
			...(bounds.from === undefined ? [] : [{ sql: "sequence_number >= ?", params: [bounds.from] }]),
			...(bounds.to === undefined ? [] : [{ sql: "sequence_number <= ?", params: [bounds.to] }]),
		])
		// Parenthesised, so a caller can AND more onto it.
		return { sql: `(${condition.sql})`, params: condition.params }
	}

	return { compileFilter }
}

export type SqliteFilterCompiler = ReturnType<typeof makeSqliteFilterCompiler>
