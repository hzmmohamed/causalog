/**
 * Upsert statements: insert-or-update per stamp group, an update without an
 * insert part, and the tombstoned table's join with the stored row.
 *
 * Not exported by any published entry point (DR-15): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 * @module
 */
import { DateTime, HashMap, Option, Result } from "effect"
import * as Arr from "effect/Array"
import * as Order from "effect/Order"

import { source } from "../Carriers.js"
import type { Carrier, SourceColumn } from "../Carriers.js"
import type { ColumnModel, TableModel } from "../Declaration.js"
import * as QbStatements from "../qb/QbStatements.js"
import * as Tombstone from "../Tombstone.js"
import {
	beatsSql,
	checkGroupOrder,
	checkKey,
	columnsOf,
	emptySql,
	fail,
	groupColumnsOf,
	keyColumns,
	primaryKey,
	returning,
	stampColumnsOf,
	tombstonedPlan,
	tupleEq,
} from "./Statement.js"
import type { EmitError, Rendered } from "./Statement.js"
import type { Combine } from "@causalog/projection"
import { SqlText } from "@causalog/projection/internal"

interface Signature {
	readonly insert: Option.Option<ReadonlyArray<string>>
	readonly groups: ReadonlyArray<readonly [string, ReadonlyArray<string>]>
}

const signatureOf = (u: Combine.CombinedUpsert): Signature => ({
	insert: Option.map(u.insert, (i) => Arr.sort(Object.keys(i.values), Order.String)),
	groups: Arr.map(
		Arr.sort(
			Arr.fromIterable(u.groups),
			Order.mapInput(Order.String, ([g]: readonly [string, unknown]) => g)
		),
		([g, w]) => [g, Arr.sort(Object.keys(w.set), Order.String)] as const
	),
})

const newer = (model: TableModel, group: string, incoming: string, target: string) =>
	beatsSql(model, group, incoming, target)

/**
 * On a tombstoned table, a stamped group's write sets only the columns the
 * group owns, and an insert part none of them: a delete resets exactly
 * a group's columns, so a column outside them would outlive it.
 */
const checkGroupColumns = (model: TableModel, signature: Signature): Result.Result<void, EmitError> => {
	const stray = [
		...signature.groups
			.filter(([g]) => Arr.contains(model.lww, g))
			.flatMap(([g, cols]) =>
				Arr.map(
					Arr.filter(cols, (c) => !Arr.contains(groupColumnsOf(model, g), c)),
					(c) => `${c} is not a column of the ${g} group (${groupColumnsOf(model, g).join(", ")})`
				)
			),
		...Arr.flatMap(Option.getOrElse(signature.insert, () => []), (c) =>
			Arr.map(
				Arr.filter(model.lww, (g) => Arr.contains(groupColumnsOf(model, g), c)),
				(g) => `the insert part sets ${c}, a column of the ${g} group`
			)
		),
	]
	return Arr.isReadonlyArrayNonEmpty(stray)
		? Result.map(fail(model.name, "GROUP_COLUMN", `${model.name}: ${stray.join("; ")}`), () => undefined)
		: Result.void
}

const renderUpsertGroup = (
	model: TableModel,
	pk: ReadonlyArray<ColumnModel>,
	signature: Signature,
	upserts: ReadonlyArray<Combine.CombinedUpsert>,
	carrier: Carrier
): Result.Result<Rendered, EmitError> =>
	Result.gen(function* () {
		// A group that writes no column and is not declared is an insert-only
		// upsert's: it writes nothing and has no stamp.
		const groups = Arr.filter(
			signature.groups,
			([g, cols]) =>
				cols.length > 0 || Arr.contains(model.lww, g) || Arr.contains(model.restated, g)
		)
		const undeclared = Arr.filter(
			groups,
			([g]) => !Arr.contains(model.lww, g) && !Arr.contains(model.restated, g)
		)
		if (Arr.isReadonlyArrayNonEmpty(undeclared)) {
			return yield* fail(
				model.name,
				"UNDECLARED_GROUP",
				`stamp group ${Arr.headNonEmpty(undeclared)[0]} is not in ${model.name}'s lww groups (${model.lww.join(", ")}) nor its restated groups (${model.restated.join(", ")})`
			)
		}
		if (model.tombstones) yield* checkGroupColumns(model, signature)
		yield* checkGroupOrder(model, upserts)
		const keys = Arr.map(upserts, (u) => u.key)
		yield* Result.all(Arr.map(keys, (k) => checkKey(model, k)))
		const writeOf = (u: Combine.CombinedUpsert, g: string) => HashMap.getUnsafe(u.groups, g)
		const isStamped = (g: string) => Arr.contains(model.lww, g)
		const insertNames = Option.getOrElse(signature.insert, () => [])
		const insertColumns = yield* columnsOf(model, insertNames)
		const groupColumns = yield* Result.all(
			Arr.map(groups, ([g, cols]) =>
				Result.map(columnsOf(model, cols), (columns) => ({ group: g, columns }))
			)
		)
		// The touch column: the greatest stamp time among the key's writes.
		const touch = Option.filter(
			Option.fromNullishOr(model.touch),
			(t) => !Arr.contains(insertNames, t) && !Arr.some(groups, ([, cols]) => Arr.contains(cols, t))
		)
		const touchAt = (u: Combine.CombinedUpsert) =>
			Arr.reduce(
				[
					...Option.toArray(Option.map(u.insert, (i) => i.stamp.at)),
					...Arr.map(groups, ([g]) => writeOf(u, g).stamp.at),
				],
				Option.none<DateTime.Utc>(),
				(max, at) =>
					Option.some(Option.match(max, { onNone: () => at, onSome: (m) => DateTime.max(m, at) }))
			)
		const sourceColumns: ReadonlyArray<SourceColumn> = [
			...keyColumns(pk, keys),
			...Arr.map(insertColumns, (c) => ({
				name: c.name,
				pgType: c.pgType,
				values: Arr.map(upserts, (u) =>
					Option.match(u.insert, { onNone: () => null, onSome: (i) => i.values[c.name] })
				),
			})),
			...Arr.flatMap(groupColumns, ({ group, columns }) => [
				...Arr.map(columns, (c) => ({
					name: c.name,
					pgType: c.pgType,
					values: Arr.map(upserts, (u) => writeOf(u, group).set[c.name]),
				})),
				...(isStamped(group)
					? [
							{
								name: stampColumnsOf(model, group)[0],
								pgType: "timestamp with time zone",
								values: Arr.map(upserts, (u) => writeOf(u, group).stamp.at),
							},
							{
								name: stampColumnsOf(model, group)[1],
								pgType: "text",
								values: Arr.map(upserts, (u) => writeOf(u, group).stamp.event),
							},
						]
					: []),
			]),
			...Option.match(touch, {
				onNone: () => [],
				onSome: (t) => [
					{
						name: t,
						pgType: "timestamp with time zone",
						values: Arr.map(upserts, (u) => Option.getOrNull(touchAt(u))),
					},
				],
			}),
		]
		const src = source(sourceColumns, upserts.length, carrier)
		const pkNames = Arr.map(pk, (c) => c.name)
		const written = Arr.map(groupColumns, ({ group, columns }) => ({
			group,
			stamped: isStamped(group),
			columns: [
				...Arr.map(columns, (c) => c.name),
				...(isStamped(group) ? stampColumnsOf(model, group) : []),
			],
		}))
		const stamped = Arr.filter(written, (w) => w.stamped)
		// Restated groups write unconditionally, so a statement that has one has no guard.
		const guarded = stamped.length === written.length
		const caseNeeded = written.length > 1
		const guard = (incoming: string) =>
			Arr.map(stamped, ({ group }) => newer(model, group, incoming, "t")).join(" OR ")
		const assignments = (incoming: string) =>
			[
				...Arr.flatMap(written, ({ group, stamped: isGroupStamped, columns }) =>
					Arr.map(columns, (c) =>
						caseNeeded && isGroupStamped
							? `${SqlText.quoteIdent(c)} = CASE WHEN ${newer(model, group, incoming, "t")} THEN ${incoming}.${SqlText.quoteIdent(c)} ELSE t.${SqlText.quoteIdent(c)} END`
							: `${SqlText.quoteIdent(c)} = ${incoming}.${SqlText.quoteIdent(c)}`
					)
				),
				...Option.match(touch, {
					onNone: () => [],
					onSome: (t) => [
						`${SqlText.quoteIdent(t)} = GREATEST(t.${SqlText.quoteIdent(t)}, ${incoming}.${SqlText.quoteIdent(t)})`,
					],
				}),
			].join(", ")
		const where = (incoming: string) => (guarded ? ` WHERE ${guard(incoming)}` : "")

		if (model.tombstones) {
			return renderTombstoned(model, pkNames, signature, upserts, sourceColumns, written, touch, carrier)
		}

		if (Option.isSome(signature.insert)) {
			const absent = Arr.filter(model.lww, (g) => !Arr.some(written, (w) => w.group === g))
			const insertList = [
				...Arr.map(sourceColumns, (c) => SqlText.quoteIdent(c.name)),
				...Arr.flatMap(absent, (g) => Arr.map(stampColumnsOf(model, g), SqlText.quoteIdent)),
			].join(", ")
			const selectList = [
				...Arr.map(sourceColumns, (c) => `u.${SqlText.quoteIdent(c.name)}`),
				...Arr.flatMap(absent, () => [`'-infinity'::timestamptz`, `''`]),
			].join(", ")
			const conflict =
				written.length === 0
					? "DO NOTHING"
					: `DO UPDATE SET ${assignments("EXCLUDED")}${where("EXCLUDED")}`
			return {
				table: model.name,
				kind: "upsert" as const,
				text: `WITH w AS (INSERT INTO ${SqlText.quoteIdent(model.name)} AS t (${insertList}) SELECT ${selectList} FROM (${src.select}) AS u ON CONFLICT (${Arr.map(pkNames, SqlText.quoteIdent).join(", ")}) ${conflict} RETURNING 1) ${returning("w")}`,
				params: src.params,
				rows: upserts.length,
			}
		}
		if (written.length === 0) {
			// Nothing to write and nothing to insert: a no-op the caller still counts.
			return {
				table: model.name,
				kind: "update" as const,
				text: `SELECT 0 AS touched, 0 AS missed`,
				params: [],
				rows: upserts.length,
			}
		}
		return {
			table: model.name,
			kind: "update" as const,
			text: `WITH u AS (${src.select}), w AS (UPDATE ${SqlText.quoteIdent(model.name)} AS t SET ${assignments("u")} FROM u WHERE ${tupleEq("t", "u", pkNames)}${guarded ? ` AND (${guard("u")})` : ""} RETURNING 1) SELECT (SELECT count(*) FROM w)::int AS touched, (SELECT count(*) FROM u WHERE NOT EXISTS (SELECT 1 FROM ${SqlText.quoteIdent(model.name)} AS t WHERE ${tupleEq("t", "u", pkNames)}))::int AS missed`,
			params: src.params,
			rows: upserts.length,
		}
	})

/**
 * An upsert on a tombstoned table (`Tombstone.ts`): always an `INSERT … ON
 * CONFLICT`, so an upsert reaching no row stores it (a shadow row when it has
 * no insert part: `__created_*` null, hidden until the creating intent
 * arrives). On conflict each part is a join with the stored row:
 *
 * - a stamped group is written when its stamp beats the group's and the
 *   tombstone (a write stamped after the tombstone revives the row);
 * - the insert-only columns and `__created_*` take the creating intent with
 *   the least stamp (insert-once = min by stamp), tombstone or not;
 * - restated groups write unconditionally, as on a plain table.
 *
 * `missed` counts the shadow rows the statement created.
 *
 * A table declared with effect-qb renders the same statement as an effect-qb
 * plan (`qb/QbStatements.ts`) when that module supports it.
 */
const renderTombstoned = (
	model: TableModel,
	pkNames: ReadonlyArray<string>,
	signature: Signature,
	upserts: ReadonlyArray<Combine.CombinedUpsert>,
	columns: ReadonlyArray<SourceColumn>,
	written: ReadonlyArray<{
		readonly group: string
		readonly stamped: boolean
		readonly columns: ReadonlyArray<string>
	}>,
	touch: Option.Option<string>,
	carrier: Carrier
): Rendered => {
	const creating = Option.isSome(signature.insert)
	const insertNames = Option.getOrElse(signature.insert, () => [])
	if (!creating && written.length === 0) {
		// Nothing to write and nothing to create: a no-op the caller still counts.
		return {
			table: model.name,
			kind: "update",
			text: `SELECT 0 AS touched, 0 AS missed`,
			params: [],
			rows: upserts.length,
		}
	}
	const created: ReadonlyArray<SourceColumn> = creating
		? [
				{
					name: Tombstone.CREATED_AT,
					pgType: "timestamp with time zone",
					values: Arr.map(upserts, (u) =>
						Option.match(u.insert, { onNone: () => null, onSome: (i) => i.stamp.at })
					),
				},
				{
					name: Tombstone.CREATED_EVENT,
					pgType: "text",
					values: Arr.map(upserts, (u) =>
						Option.match(u.insert, { onNone: () => null, onSome: (i) => i.stamp.event })
					),
				},
			]
		: []
	const sourceColumns = [...columns, ...created]
	if (QbStatements.supports(model, sourceColumns, carrier)) {
		return QbStatements.tombstonedUpsert({
			model,
			columns,
			created,
			insertNames,
			written,
			touch,
			rows: upserts.length,
			stampColumns: (group) => stampColumnsOf(model, group),
			plan: tombstonedPlan(model, written),
		})
	}
	const src = source(sourceColumns, upserts.length, carrier)
	const absent = Arr.filter(model.lww, (g) => !Arr.some(written, (w) => w.group === g))
	const insertList = [
		...Arr.map(sourceColumns, (c) => SqlText.quoteIdent(c.name)),
		...Arr.flatMap(absent, (g) => Arr.map(stampColumnsOf(model, g), SqlText.quoteIdent)),
		...(creating ? [] : [SqlText.quoteIdent(Tombstone.CREATED_AT), SqlText.quoteIdent(Tombstone.CREATED_EVENT)]),
	].join(", ")
	const selectList = [
		...Arr.map(sourceColumns, (c) => `u.${SqlText.quoteIdent(c.name)}`),
		...Arr.flatMap(absent, () => [Tombstone.UNWRITTEN_AT, Tombstone.UNWRITTEN_EVENT]),
		...(creating ? [] : ["NULL", "NULL"]),
	].join(", ")
	const tombstone = Tombstone.stampTuple("t", Tombstone.DELETED_AT, Tombstone.DELETED_EVENT)
	const groupWins = (group: string) => {
		const [at, event] = stampColumnsOf(model, group)
		const incoming = Tombstone.stampTuple("EXCLUDED", at, event)
		return `(${beatsSql(model, group, "EXCLUDED", "t")} AND (t.${SqlText.quoteIdent(Tombstone.DELETED_AT)} IS NULL OR ${incoming} > ${tombstone}))`
	}
	const insertWins = `(t.${SqlText.quoteIdent(Tombstone.CREATED_EVENT)} IS NULL OR ${Tombstone.stampTuple("EXCLUDED", Tombstone.CREATED_AT, Tombstone.CREATED_EVENT)} < ${Tombstone.stampTuple("t", Tombstone.CREATED_AT, Tombstone.CREATED_EVENT)})`
	const when = (condition: string, c: string, value = `EXCLUDED.${SqlText.quoteIdent(c)}`) =>
		`${SqlText.quoteIdent(c)} = CASE WHEN ${condition} THEN ${value} ELSE t.${SqlText.quoteIdent(c)} END`
	const plan = tombstonedPlan(model, written)
	const touchParts = [
		creating
			? `CASE WHEN ${insertWins} THEN EXCLUDED.${SqlText.quoteIdent(Tombstone.CREATED_AT)} ELSE t.${SqlText.quoteIdent(Tombstone.CREATED_AT)} END`
			: `t.${SqlText.quoteIdent(Tombstone.CREATED_AT)}`,
		...Arr.map(plan.stamps, ({ group, at, written: isWritten }) =>
			isWritten
				? `CASE WHEN ${groupWins(group)} THEN EXCLUDED.${SqlText.quoteIdent(at)} ELSE t.${SqlText.quoteIdent(at)} END`
				: `t.${SqlText.quoteIdent(at)}`
		),
	]
	const assignments = [
		...Arr.flatMap(written, ({ group, stamped, columns: cs }) =>
			Arr.map(cs, (c) =>
				stamped ? when(groupWins(group), c) : `${SqlText.quoteIdent(c)} = EXCLUDED.${SqlText.quoteIdent(c)}`
			)
		),
		...Arr.map(plan.omitted, ({ group, column }) => when(groupWins(group), column, emptySql(model, column))),
		...(creating
			? Arr.map([...insertNames, Tombstone.CREATED_AT, Tombstone.CREATED_EVENT], (c) =>
					when(insertWins, c)
				)
			: []),
		...Option.match(touch, {
			onNone: () => [],
			onSome: (t) => [`${SqlText.quoteIdent(t)} = GREATEST(${touchParts.join(", ")})`],
		}),
	].join(", ")
	// Restated groups write unconditionally, so a statement that has one has no guard.
	const guarded = Arr.every(written, (w) => w.stamped)
	const guard = [
		...Arr.map(
			Arr.filter(written, (w) => w.stamped),
			(w) => groupWins(w.group)
		),
		...(creating ? [insertWins] : []),
	].join(" OR ")
	return {
		table: model.name,
		kind: creating ? "upsert" : "update",
		text: `WITH w AS (INSERT INTO ${SqlText.quoteIdent(Tombstone.relationOf(model))} AS t (${insertList}) SELECT ${selectList} FROM (${src.select}) AS u ON CONFLICT (${Arr.map(pkNames, SqlText.quoteIdent).join(", ")}) DO UPDATE SET ${assignments}${guarded ? ` WHERE ${guard}` : ""} RETURNING (xmax = 0) AS inserted) SELECT count(*)::int AS touched, ${creating ? "0" : "(count(*) FILTER (WHERE inserted))::int"} AS missed FROM w`,
		params: src.params,
		rows: upserts.length,
	}
}

export const renderUpserts = (
	model: TableModel,
	intents: Combine.TableIntents,
	carrier: Carrier
): Result.Result<ReadonlyArray<Rendered>, EmitError> => {
	const upserts = Arr.fromIterable(HashMap.values(intents.upserts))
	if (upserts.length === 0) return Result.succeed([])
	return Result.flatMap(primaryKey(model), (pk) => {
		const bySignature = Arr.groupBy(upserts, (u) => JSON.stringify(signatureOf(u)))
		return Result.all(
			Arr.map(
				Arr.sort(
					Object.entries(bySignature),
					Order.mapInput(Order.String, ([s]: readonly [string, unknown]) => s)
				),
				([, group]) => renderUpsertGroup(model, pk, signatureOf(group[0]), group, carrier)
			)
		)
	})
}
