/**
 * Delete statements: a causal `DELETE`, or a tombstone on a tombstoned table.
 *
 * Not exported by any published entry point (DR-15): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 * @module
 */
import { HashMap, Option, Result } from "effect"
import * as Arr from "effect/Array"

import { source } from "../Carriers.js"
import type { Carrier } from "../Carriers.js"
import type { TableModel } from "../Declaration.js"
import * as QbStatements from "../qb/QbStatements.js"
import * as Tombstone from "../Tombstone.js"
import {
	checkKey,
	fail,
	emptySql,
	groupColumnsOf,
	keyColumns,
	primaryKey,
	returning,
	stampColumnsOf,
	tupleEq,
} from "./Statement.js"
import type { EmitError, Rendered } from "./Statement.js"
import type { Combine } from "@causalog/projection"
import { SqlText } from "@causalog/projection/internal"

/**
 * A causal `DELETE` (a table without tombstones: a counter table, an
 * unchecked one): the row is removed, and the batch's upserts the delete
 * dominates were pruned before (`Combine.pruneDeleted`).
 *
 * A tombstoned table (`Tombstone.ts`) keeps the row: the tombstone is the
 * greatest delete stamp, and every stamped group written at or below it is
 * reset to unwritten: its stamp `(-infinity, '')`, the columns it owns their
 * empty value (default or null), so a later revival by another group does
 * not show them. The touch column becomes the greatest stamp time of
 * the parts left visible. A delete arriving before anything else on the key
 * leaves a tombstone-only row (not created, so hidden). A table declared
 * with effect-qb renders it as an effect-qb plan (`qb/QbStatements.ts`).
 */
export const renderDeletes = (
	model: TableModel,
	intents: Combine.TableIntents,
	carrier: Carrier
): Result.Result<ReadonlyArray<Rendered>, EmitError> => {
	const deletes = Arr.fromIterable(HashMap.values(intents.deletes))
	const keys = Arr.map(deletes, (d) => d.key)
	return keys.length === 0
		? Result.succeed([])
		: Result.gen(function* () {
				const pk = yield* primaryKey(model)
				yield* Result.all(Arr.map(keys, (k) => checkKey(model, k)))
				// An ordered group keeps only its winner, which a tombstone cannot split (QL03b).
				const ordered = Object.keys(model.groupOrder ?? {})
				if (ordered.length > 0)
					return yield* fail(
						model.name,
						"ORDERED_DELETE",
						`${model.name} has ordered groups (${ordered.join(", ")}): its rows are never deleted`
					)
				const names = Arr.map(pk, (c) => c.name)
				const relation = SqlText.quoteIdent(Tombstone.relationOf(model))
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
				const dominated = (g: string) => {
					const [at, event] = stampColumnsOf(model, g)
					return `${Tombstone.stampTuple("t", at, event)} <= ${tombstone}`
				}
				const resetTo = (g: string, c: string, value: string) =>
					`${SqlText.quoteIdent(c)} = CASE WHEN ${dominated(g)} THEN ${value} ELSE t.${SqlText.quoteIdent(c)} END`
				// A reset group is unwritten: its stamp, and every column it owns empty (T36c).
				const reset = Arr.flatMap(model.lww, (g) => {
					const [at, event] = stampColumnsOf(model, g)
					return [
						resetTo(g, at, Tombstone.UNWRITTEN_AT),
						resetTo(g, event, Tombstone.UNWRITTEN_EVENT),
						...Arr.map(groupColumnsOf(model, g), (c) => resetTo(g, c, emptySql(model, c))),
					]
				})
				// The touch column: the greatest stamp time among the parts the delete leaves visible.
				const touch = Option.match(Option.fromNullishOr(model.touch), {
					onNone: () => [],
					onSome: (t) => [
						`${SqlText.quoteIdent(t)} = GREATEST(${[
							`t.${SqlText.quoteIdent(Tombstone.CREATED_AT)}`,
							...Arr.map(
								model.lww,
								(g) => `CASE WHEN ${dominated(g)} THEN NULL ELSE t.${SqlText.quoteIdent(stampColumnsOf(model, g)[0])} END`
							),
						].join(", ")})`,
					],
				})
				const insertList = [
					...Arr.map(names, SqlText.quoteIdent),
					SqlText.quoteIdent(Tombstone.DELETED_AT),
					SqlText.quoteIdent(Tombstone.DELETED_EVENT),
					SqlText.quoteIdent(Tombstone.CREATED_AT),
					SqlText.quoteIdent(Tombstone.CREATED_EVENT),
					...Arr.flatMap(model.lww, (g) => Arr.map(stampColumnsOf(model, g), SqlText.quoteIdent)),
				].join(", ")
				const selectList = [
					...Arr.map(names, (n) => `u.${SqlText.quoteIdent(n)}`),
					`u.${SqlText.quoteIdent(Tombstone.DELETED_AT)}`,
					`u.${SqlText.quoteIdent(Tombstone.DELETED_EVENT)}`,
					"NULL",
					"NULL",
					...Arr.flatMap(model.lww, () => [Tombstone.UNWRITTEN_AT, Tombstone.UNWRITTEN_EVENT]),
				].join(", ")
				const assignments = [
					`${SqlText.quoteIdent(Tombstone.DELETED_AT)} = EXCLUDED.${SqlText.quoteIdent(Tombstone.DELETED_AT)}`,
					`${SqlText.quoteIdent(Tombstone.DELETED_EVENT)} = EXCLUDED.${SqlText.quoteIdent(Tombstone.DELETED_EVENT)}`,
					...reset,
					...touch,
				].join(", ")
				return [
					{
						table: model.name,
						kind: "delete" as const,
						text: `WITH d AS (INSERT INTO ${relation} AS t (${insertList}) SELECT ${selectList} FROM (${src.select}) AS u ON CONFLICT (${Arr.map(names, SqlText.quoteIdent).join(", ")}) DO UPDATE SET ${assignments} WHERE t.${SqlText.quoteIdent(Tombstone.DELETED_AT)} IS NULL OR ${tombstone} > ${Tombstone.stampTuple("t", Tombstone.DELETED_AT, Tombstone.DELETED_EVENT)} RETURNING 1) ${returning("d")}`,
						params: src.params,
						rows: keys.length,
					},
				]
			})
}
