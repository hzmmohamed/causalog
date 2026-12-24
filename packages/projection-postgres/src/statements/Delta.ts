/**
 * Delta and undo statements: counters added per key, and the contribution
 * log an undoable delta table keeps.
 *
 * Not exported by any published entry point (DR-15): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 * @module
 */
import { HashMap, Result } from "effect"
import * as Arr from "effect/Array"
import * as Order from "effect/Order"

import { source } from "../Carriers.js"
import type { Carrier } from "../Carriers.js"
import { isDeltaType } from "../Declaration.js"
import type { TableModel } from "../Declaration.js"
import { checkKey, columnsOf, fail, keyColumns, primaryKey, returning, stampColumnsOf } from "./Statement.js"
import type { EmitError, Rendered } from "./Statement.js"
import { Combine, type Intent } from "@causalog/projection"
import { SqlText } from "@causalog/projection/internal"

/** Numeric columns outside the key: what a delta may add to. */
const numericColumns = (model: TableModel) =>
	Arr.filter(
		model.columns,
		(c) => !Arr.contains(model.primaryKey, c.name) && isDeltaType(c.pgType)
	)

/** The contribution log of an undoable delta table. */
export const appliedLogName = (table: string): string => `${table}__applied`

/**
 * DDL of the contribution log (`deltas: { undo: true }`), unqualified. With
 * `postgraphile`, its comment is `@omit`.
 */
export const appliedLogDdl = (
	table: string,
	options: { readonly postgraphile: boolean }
): ReadonlyArray<string> => [
	`CREATE TABLE IF NOT EXISTS ${SqlText.quoteIdent(appliedLogName(table))} (
		event_id TEXT NOT NULL,
		key JSONB NOT NULL,
		delta JSONB,
		undone_at TIMESTAMPTZ,
		PRIMARY KEY (event_id, key)
	)`,
	`COMMENT ON TABLE ${SqlText.quoteIdent(appliedLogName(table))} IS E'${options.postgraphile ? "@omit\\n" : ""}Contribution log of ${table}: what each event added per key, and whether it was undone'`,
]

const keyJson = (key: Intent.Key) =>
	Object.fromEntries(
		Arr.sort(
			Object.entries(key),
			Order.mapInput(Order.String, ([k]: readonly [string, unknown]) => k)
		)
	)

export const renderDeltas = (
	model: TableModel,
	intents: Combine.TableIntents,
	carrier: Carrier
): Result.Result<ReadonlyArray<Rendered>, EmitError> => {
	const deltas = Arr.filter(
		Arr.fromIterable(HashMap.values(intents.deltas)),
		(d) => !HashMap.isEmpty(d.contributions)
	)
	if (deltas.length === 0) return Result.succeed([])
	return Result.gen(function* () {
		const pk = yield* primaryKey(model)
		yield* Result.all(Arr.map(deltas, (d) => checkKey(model, d.key)))
		const added = Arr.sort(
			Arr.dedupe(
				Arr.flatMap(deltas, (d) =>
					Arr.flatMap(Arr.fromIterable(HashMap.values(d.contributions)), (add) => Object.keys(add))
				)
			),
			Order.String
		)
		const addColumns = yield* columnsOf(model, added)
		const pkNames = Arr.map(pk, (c) => c.name)
		const conflictSet = Arr.map(
			added,
			(c) => `${SqlText.quoteIdent(c)} = t.${SqlText.quoteIdent(c)} + EXCLUDED.${SqlText.quoteIdent(c)}`
		).join(", ")
		// A table with stamped groups beside its deltas (a reducer's warm row, QL03b): Postgres checks
		// NOT NULL before ON CONFLICT, so the insert names every group's stamp, unwritten.
		const unwritten = Arr.flatMap(model.lww, (g) => stampColumnsOf(model, g))
		const insertList = [...pkNames, ...added, ...unwritten].map(SqlText.quoteIdent).join(", ")
		const selectList = [
			...[...pkNames, ...added].map(SqlText.quoteIdent),
			...Arr.flatMap(model.lww, () => [`'-infinity'::timestamptz`, `''`]),
		].join(", ")
		const onConflict = `ON CONFLICT (${pkNames.map(SqlText.quoteIdent).join(", ")}) DO UPDATE SET ${conflictSet}`

		if (model.deltas?.undo !== true) {
			const sums = Arr.map(deltas, Combine.sumContributions)
			const src = source(
				[
					...keyColumns(
						pk,
						Arr.map(deltas, (d) => d.key)
					),
					...Arr.map(addColumns, (c) => ({
						name: c.name,
						pgType: c.pgType,
						values: Arr.map(sums, (s) => s[c.name] ?? 0),
					})),
				],
				deltas.length,
				carrier
			)
			return [
				{
					table: model.name,
					kind: "delta" as const,
					text: `WITH w AS (INSERT INTO ${SqlText.quoteIdent(model.name)} AS t (${insertList}) SELECT ${selectList} FROM (${src.select}) AS u ${onConflict} RETURNING 1) ${returning("w")}`,
					params: src.params,
					rows: deltas.length,
				},
			]
		}

		// Logged: one source row per (key, event); only pairs the log did not hold are added.
		const pairs = Arr.flatMap(deltas, (d) =>
			Arr.map(Arr.fromIterable(d.contributions), ([event, add]) => ({ key: d.key, event, add }))
		)
		const src = source(
			[
				...keyColumns(
					pk,
					Arr.map(pairs, (p) => p.key)
				),
				...Arr.map(addColumns, (c) => ({
					name: c.name,
					pgType: c.pgType,
					values: Arr.map(pairs, (p) => p.add[c.name] ?? 0),
				})),
				{ name: "__event", pgType: "text", values: Arr.map(pairs, (p) => p.event) },
				{ name: "__key", pgType: "jsonb", values: Arr.map(pairs, (p) => keyJson(p.key)) },
				{ name: "__delta", pgType: "jsonb", values: Arr.map(pairs, (p) => p.add) },
			],
			pairs.length,
			carrier
		)
		const log = SqlText.quoteIdent(appliedLogName(model.name))
		return [
			{
				table: model.name,
				kind: "delta" as const,
				text: `WITH u AS (${src.select}), logged AS (INSERT INTO ${log} (event_id, key, delta) SELECT u.__event, u.__key, u.__delta FROM u ON CONFLICT (event_id, key) DO NOTHING RETURNING event_id, key), sums AS (SELECT ${Arr.map(
					pkNames,
					(c) => `u.${SqlText.quoteIdent(c)}`
				).join(
					", "
				)}, ${Arr.map(added, (c) => `sum(u.${SqlText.quoteIdent(c)}) AS ${SqlText.quoteIdent(c)}`).join(", ")} FROM u JOIN logged l ON l.event_id = u.__event AND l.key = u.__key GROUP BY ${Arr.map(
					pkNames,
					(c) => `u.${SqlText.quoteIdent(c)}`
				).join(
					", "
				)}), w AS (INSERT INTO ${SqlText.quoteIdent(model.name)} AS t (${insertList}) SELECT ${selectList} FROM sums ${onConflict} RETURNING 1) ${returning("w")}`,
				params: src.params,
				rows: pairs.length,
			},
		]
	})
}

export const renderUndos = (
	model: TableModel,
	intents: Combine.TableIntents
): Result.Result<ReadonlyArray<Rendered>, EmitError> => {
	const pairs = Arr.flatMap(Arr.fromIterable(HashMap.values(intents.deltas)), (d) =>
		Arr.map(Arr.fromIterable(d.undos), (event) => ({ key: d.key, event }))
	)
	if (pairs.length === 0) return Result.succeed([])
	if (model.deltas?.undo !== true) {
		return fail(
			model.name,
			"UNDO_WITHOUT_LOG",
			`${model.name} receives undos but is not declared deltas: { undo: true }`
		)
	}
	return Result.gen(function* () {
		const pk = yield* primaryKey(model)
		yield* Result.all(Arr.map(pairs, (p) => checkKey(model, p.key)))
		const counters = numericColumns(model)
		const log = SqlText.quoteIdent(appliedLogName(model.name))
		const src = source(
			[
				{ name: "key", pgType: "jsonb", values: Arr.map(pairs, (p) => keyJson(p.key)) },
				{ name: "event_id", pgType: "text", values: Arr.map(pairs, (p) => p.event) },
			],
			pairs.length,
			"unnest"
		)
		const sums = Arr.map(
			counters,
			(c) => `sum(COALESCE((p.delta->>${SqlText.literal(c.name)})::numeric, 0)) AS ${SqlText.quoteIdent(c.name)}`
		).join(", ")
		const subtract = Arr.map(
			counters,
			(c) => `${SqlText.quoteIdent(c.name)} = t.${SqlText.quoteIdent(c.name)} - s.${SqlText.quoteIdent(c.name)}`
		).join(", ")
		const keyMatch = Arr.map(
			pk,
			(c) => `t.${SqlText.quoteIdent(c.name)} = (s.key->>${SqlText.literal(c.name)})::${c.pgType}`
		).join(" AND ")
		return [
			{
				table: model.name,
				kind: "undo" as const,
				// A key left with no applied contribution loses its row, as in the
				// model (a row exists while something counts in it), so a delta and its
				// undo give the same rows whether they meet in one batch or not.
				text: `WITH u AS (${src.select}), prev AS (SELECT a.key, a.delta FROM ${log} AS a JOIN u ON a.event_id = u.event_id AND a.key = u.key WHERE a.undone_at IS NULL AND a.delta IS NOT NULL), marked AS (INSERT INTO ${log} AS a (event_id, key, delta, undone_at) SELECT u.event_id, u.key, NULL, now() FROM u ON CONFLICT (event_id, key) DO UPDATE SET undone_at = now() WHERE a.undone_at IS NULL RETURNING 1), s AS (SELECT p.key${counters.length === 0 ? "" : `, ${sums}`} FROM prev AS p GROUP BY p.key), remaining AS (SELECT DISTINCT a.key FROM ${log} AS a JOIN s ON a.key = s.key WHERE a.undone_at IS NULL AND a.delta IS NOT NULL AND NOT EXISTS (SELECT 1 FROM u WHERE u.event_id = a.event_id AND u.key = a.key)), gone AS (DELETE FROM ${SqlText.quoteIdent(model.name)} AS t USING s WHERE ${keyMatch} AND s.key NOT IN (SELECT key FROM remaining) RETURNING 1)${
					counters.length === 0
						? " SELECT (SELECT count(*) FROM gone)::int AS touched, 0 AS missed"
						: `, w AS (UPDATE ${SqlText.quoteIdent(model.name)} AS t SET ${subtract} FROM s WHERE ${keyMatch} AND s.key IN (SELECT key FROM remaining) RETURNING 1) SELECT ((SELECT count(*) FROM w) + (SELECT count(*) FROM gone))::int AS touched, 0 AS missed`
				}`,
				params: src.params,
				rows: pairs.length,
			},
		]
	})
}

