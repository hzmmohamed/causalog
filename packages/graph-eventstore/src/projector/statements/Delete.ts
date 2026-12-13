/**
 * Delete statements: a causal `DELETE`, or a tombstone on a tombstoned table.
 *
 * Not exported by any published entry point (DR-15, T43): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 * @module
 */
import { HashMap, Result } from "effect"
import * as Arr from "effect/Array"

import { source } from "../Carriers.js"
import type { Carrier } from "../Carriers.js"
import type { TableIntents } from "../Combine.js"
import type { TableModel } from "../Declaration.js"
import * as QbStatements from "../qb/QbStatements.js"
import { quoteIdent } from "../SqlText.js"
import * as Tombstone from "../Tombstone.js"
import { checkKey, keyColumns, primaryKey, returning, stampColumnsOf, tupleEq } from "./Statement.js"
import type { EmitError, Rendered } from "./Statement.js"

/**
 * A causal `DELETE` (a table without tombstones: a counter table, an
 * unchecked one): the row is removed, and the batch's upserts the delete
 * dominates were pruned before (`Combine.pruneDeleted`).
 *
 * A tombstoned table (`Tombstone.ts`) keeps the row: the tombstone is the
 * greatest delete stamp, and every stamped group written at or below it is
 * reset to unwritten. A delete arriving before anything else on the key
 * leaves a tombstone-only row (not created, so hidden). A table declared
 * with effect-qb renders it as an effect-qb plan (`qb/QbStatements.ts`, QL06).
 */
export const renderDeletes = (
	model: TableModel,
	intents: TableIntents,
	carrier: Carrier
): Result.Result<ReadonlyArray<Rendered>, EmitError> => {
	const deletes = Arr.fromIterable(HashMap.values(intents.deletes))
	const keys = Arr.map(deletes, (d) => d.key)
	return keys.length === 0
		? Result.succeed([])
		: Result.gen(function* () {
				const pk = yield* primaryKey(model)
				yield* Result.all(Arr.map(keys, (k) => checkKey(model, k)))
				const names = Arr.map(pk, (c) => c.name)
				const relation = quoteIdent(Tombstone.relationOf(model))
				if (!model.tombstones) {
					const src = source(keyColumns(pk, keys), keys.length, carrier)
					return [
						{
							table: model.name,
							kind: "delete" as const,
							text: `WITH d AS (DELETE FROM ${relation} AS t USING (${src.select}) AS u WHERE ${tupleEq("t", "u", names)} RETURNING 1) ${returning("d")}`,
							params: src.params,
							rows: keys.length,
						},
					]
				}
				const deletedAt = Arr.map(deletes, (d): unknown => d.stamp.at)
				const deletedEvent = Arr.map(deletes, (d): unknown => d.stamp.event)
				if (QbStatements.supports(model, keyColumns(pk, keys), carrier)) {
					return [
						QbStatements.tombstonedDelete({
							model,
							keys: keyColumns(pk, keys),
							deletedAt,
							deletedEvent,
							rows: keys.length,
							stampColumns: (group) => stampColumnsOf(model, group),
						}),
					]
				}
				const src = source(
					[
						...keyColumns(pk, keys),
						{
							name: Tombstone.DELETED_AT,
							pgType: "timestamp with time zone",
							values: Arr.map(deletes, (d) => d.stamp.at),
						},
						{
							name: Tombstone.DELETED_EVENT,
							pgType: "text",
							values: Arr.map(deletes, (d) => d.stamp.event),
						},
					],
					keys.length,
					carrier
				)
				const tombstone = Tombstone.stampTuple("EXCLUDED", Tombstone.DELETED_AT, Tombstone.DELETED_EVENT)
				const reset = Arr.flatMap(model.lww, (g) => {
					const [at, event] = stampColumnsOf(model, g)
					const dominated = `${Tombstone.stampTuple("t", at, event)} <= ${tombstone}`
					return [
						`${quoteIdent(at)} = CASE WHEN ${dominated} THEN ${Tombstone.UNWRITTEN_AT} ELSE t.${quoteIdent(at)} END`,
						`${quoteIdent(event)} = CASE WHEN ${dominated} THEN ${Tombstone.UNWRITTEN_EVENT} ELSE t.${quoteIdent(event)} END`,
					]
				})
				const insertList = [
					...Arr.map(names, quoteIdent),
					quoteIdent(Tombstone.DELETED_AT),
					quoteIdent(Tombstone.DELETED_EVENT),
					quoteIdent(Tombstone.CREATED_AT),
					quoteIdent(Tombstone.CREATED_EVENT),
					...Arr.flatMap(model.lww, (g) => Arr.map(stampColumnsOf(model, g), quoteIdent)),
				].join(", ")
				const selectList = [
					...Arr.map(names, (n) => `u.${quoteIdent(n)}`),
					`u.${quoteIdent(Tombstone.DELETED_AT)}`,
					`u.${quoteIdent(Tombstone.DELETED_EVENT)}`,
					"NULL",
					"NULL",
					...Arr.flatMap(model.lww, () => [Tombstone.UNWRITTEN_AT, Tombstone.UNWRITTEN_EVENT]),
				].join(", ")
				const assignments = [
					`${quoteIdent(Tombstone.DELETED_AT)} = EXCLUDED.${quoteIdent(Tombstone.DELETED_AT)}`,
					`${quoteIdent(Tombstone.DELETED_EVENT)} = EXCLUDED.${quoteIdent(Tombstone.DELETED_EVENT)}`,
					...reset,
				].join(", ")
				return [
					{
						table: model.name,
						kind: "delete" as const,
						text: `WITH d AS (INSERT INTO ${relation} AS t (${insertList}) SELECT ${selectList} FROM (${src.select}) AS u ON CONFLICT (${Arr.map(names, quoteIdent).join(", ")}) DO UPDATE SET ${assignments} WHERE t.${quoteIdent(Tombstone.DELETED_AT)} IS NULL OR ${tombstone} > ${Tombstone.stampTuple("t", Tombstone.DELETED_AT, Tombstone.DELETED_EVENT)} RETURNING 1) ${returning("d")}`,
						params: src.params,
						rows: keys.length,
					},
				]
			})
}
