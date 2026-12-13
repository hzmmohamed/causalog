/**
 * The reference applier of the intent algebra (projector runtime plan P0.3;
 * closed in T36a): what every combined batch, every arrival order and every
 * emitter must equal. Used by the property tests and, in P1.5, by
 * `ctx.pending`.
 *
 * A row is a join-semilattice, so applying is a join and the result depends
 * only on the multiset of intents applied (the permutation law):
 *
 * - groups: per stamp group the write with the greatest stamp (LWW upsert =
 *   max by stamp).
 * - insert: the insert part with the least stamp (insert-once = min by
 *   stamp). A row with an insert part is *created*; one without, whose groups
 *   were written by upserts that arrived first, is a *shadow* row: hidden,
 *   and completed by the creating intent whenever it arrives.
 * - tombstone: the greatest delete stamp (delete = max by stamp). Upsert parts
 *   at or below it are hidden; a write stamped after it revives the row, with
 *   the groups not written since read as unwritten.
 * - contributions: the `add` vector of each event (delta = sum once per event
 *   id), minus the events undone (undo = remove once per event id, whether it
 *   arrives before or after the delta).
 * - restate and raw need a database and are not modelled.
 *
 * Not exported by any published entry point (DR-15, T43): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 */
import { HashMap, HashSet, Match, Option, pipe } from "effect"
import * as Arr from "effect/Array"
import * as Order from "effect/Order"

import { mergeContributions, mergeGroups, mergeInsert } from "../Combine.js"
import type { Batch, BatchItem, GroupWrite, InsertPart, TableIntents } from "../Combine.js"
import { keyString, stampLessThanOrEqualTo, stampMax } from "../Intent.js"
import type { AddVector, EventId, Key, KeyString, Stamp, TableName } from "../Intent.js"

export interface ModelRow {
	readonly key: Key
	readonly groups: HashMap.HashMap<string, GroupWrite>
	readonly insert: Option.Option<InsertPart>
	readonly tombstone: Option.Option<Stamp>
	readonly contributions: HashMap.HashMap<EventId, AddVector>
	readonly undone: HashSet.HashSet<EventId>
}

export type Model = HashMap.HashMap<TableName, HashMap.HashMap<KeyString, ModelRow>>

export const empty: Model = HashMap.empty()

const emptyRow = (key: Key): ModelRow => ({
	key,
	groups: HashMap.empty(),
	insert: Option.none(),
	tombstone: Option.none(),
	contributions: HashMap.empty(),
	undone: HashSet.empty(),
})

/** The join of two rows of one key. */
const joinRow = (a: ModelRow, b: ModelRow): ModelRow => {
	const deltas = mergeContributions(
		{ contributions: a.contributions, undos: a.undone },
		{ contributions: b.contributions, undos: b.undone }
	)
	return {
		key: a.key,
		groups: mergeGroups(a.groups, b.groups),
		insert: mergeInsert(a.insert, b.insert),
		tombstone: Option.match(a.tombstone, {
			onNone: () => b.tombstone,
			onSome: (x) =>
				Option.some(Option.match(b.tombstone, { onNone: () => x, onSome: (y) => stampMax(x, y) })),
		}),
		contributions: deltas.contributions,
		undone: deltas.undos,
	}
}

const joinInto = (model: Model, table: TableName, part: ModelRow): Model => {
	const rows = Option.getOrElse(HashMap.get(model, table), () =>
		HashMap.empty<KeyString, ModelRow>()
	)
	const k = keyString(part.key)
	return HashMap.set(
		model,
		table,
		HashMap.set(
			rows,
			k,
			Option.match(HashMap.get(rows, k), {
				onNone: () => part,
				onSome: (row) => joinRow(row, part),
			})
		)
	)
}

/** Applies one intent: a join with the row it names. */
export const apply = (model: Model, intent: BatchItem): Model =>
	pipe(
		Match.value(intent),
		Match.discriminatorsExhaustive("kind")({
			upsert: (u) =>
				joinInto(model, u.table, {
					...emptyRow(u.key),
					groups: HashMap.make([u.group, { stamp: u.stamp, set: u.set }]),
					insert: Option.map(Option.fromNullishOr(u.insert), (values) => ({
						stamp: u.stamp,
						values,
					})),
				}),
			delete: (d) => joinInto(model, d.table, { ...emptyRow(d.key), tombstone: Option.some(d.stamp) }),
			delta: (d) =>
				joinInto(model, d.table, {
					...emptyRow(d.key),
					contributions: HashMap.make([d.event, d.add]),
				}),
			undo: (u) => joinInto(model, u.table, { ...emptyRow(u.key), undone: HashSet.make(u.of) }),
			restate: () => model,
			raw: () => model,
		})
	)

const applyTable = (model: Model, table: TableName, intents: TableIntents): Model =>
	pipe(
		HashMap.reduce(intents.deletes, model, (m, d) =>
			joinInto(m, table, { ...emptyRow(d.key), tombstone: Option.some(d.stamp) })
		),
		(m) =>
			HashMap.reduce(intents.upserts, m, (x, u) =>
				joinInto(x, table, { ...emptyRow(u.key), groups: u.groups, insert: u.insert })
			),
		(m) =>
			HashMap.reduce(intents.deltas, m, (x, d) =>
				joinInto(x, table, {
					...emptyRow(d.key),
					contributions: d.contributions,
					undone: d.undos,
				})
			)
	)

/** Applies a combined batch: a join with each segment's data. */
export const applyBatch = (model: Model, batch: Batch): Model =>
	Arr.reduce(batch, model, (acc, segment) =>
		segment._tag === "Data"
			? HashMap.reduce(segment.tables, acc, (m, intents, table) => applyTable(m, table, intents))
			: acc
	)

/** Folds intents one by one, in the order given. */
export const applyAll = (model: Model, intents: ReadonlyArray<BatchItem>): Model =>
	Arr.reduce(intents, model, apply)

// ============================================================================
// Reading a row
// ============================================================================

const after = (tombstone: Option.Option<Stamp>) => (stamp: Stamp) =>
	Option.match(tombstone, { onNone: () => true, onSome: (t) => !stampLessThanOrEqualTo(stamp, t) })

/** The greatest stamp among the row's upserts (what the touch column holds, as a stamp). */
export const touched = (row: ModelRow): Option.Option<Stamp> =>
	HashMap.reduce(row.groups, Option.map(row.insert, (i) => i.stamp), (acc, write) =>
		Option.some(Option.match(acc, { onNone: () => write.stamp, onSome: (s) => stampMax(s, write.stamp) }))
	)

/** Created (it has an insert part) and not hidden by its tombstone. */
export const isLive = (row: ModelRow): boolean =>
	Option.isSome(row.insert) && Option.exists(touched(row), after(row.tombstone))

/** Group writes the creating intent has not reached yet: a shadow row (the emitter's misses). */
export const isShadow = (row: ModelRow): boolean =>
	Option.isNone(row.insert) && !HashMap.isEmpty(row.groups)

/** Shadow rows per table: what the emitter stores hidden on a tombstoned table (T36b) and counts as misses. */
export const shadows = (model: Model): Readonly<Record<TableName, number>> =>
	Object.fromEntries(
		Arr.filter(
			Arr.map(Arr.fromIterable(model), ([table, rows]) => [
				table,
				Arr.length(Arr.filter(Arr.fromIterable(HashMap.values(rows)), isShadow)),
			] as const),
			([, n]) => n > 0
		)
	)

// ============================================================================
// Plain views for comparison
// ============================================================================

const sums = (
	contributions: HashMap.HashMap<EventId, AddVector>
): Readonly<Record<string, number>> =>
	HashMap.reduce(contributions, Object.freeze<Record<string, number>>({}), (acc, add) =>
		Arr.reduce(Object.entries(add), acc, (s, [column, n]) => ({
			...s,
			[column]: (s[column] ?? 0) + n,
		}))
	)

/** A live row's columns: insert-only, then each group written after the tombstone. */
const lwwColumns = (row: ModelRow): Readonly<Record<string, unknown>> =>
	HashMap.reduce(
		HashMap.filter(row.groups, (write) => after(row.tombstone)(write.stamp)),
		{ ...Option.getOrElse(Option.map(row.insert, (i) => i.values), () => ({})) },
		(acc, write, group) => ({
			...acc,
			...write.set,
			[`${group}_at`]: write.stamp.at.epochMilliseconds,
			[`${group}_event`]: write.stamp.event,
		})
	)

const sortedStrings = (set: Iterable<string>) => Arr.sort(Arr.fromIterable(set), Order.String)

const byTableAndKey = Order.mapInput(
	Order.String,
	(r: { readonly table: string; readonly key: string }) => `${r.table}\u0000${r.key}`
)

/**
 * The rows as a reader sees them: for a live row, the insert-only and group
 * columns with their `<group>_at` / `<group>_event` stamps; the summed delta
 * columns. Shadow and deleted rows show no LWW part. With `log`, also the
 * contribution log (which events applied, which undone).
 */
export const rows = (model: Model, options: { readonly log?: boolean } = {}) =>
	Arr.sort(
		Arr.flatMap(Arr.fromIterable(model), ([table, tableRows]) =>
			Arr.getSomes(
				Arr.map(Arr.fromIterable(tableRows), ([key, row]) => {
					const live = isLive(row)
					const counted = !HashMap.isEmpty(row.contributions)
					const logged = options.log === true && (counted || HashSet.size(row.undone) > 0)
					return !live && !counted && !logged
						? Option.none()
						: Option.some({
								table,
								key,
								lww: live ? lwwColumns(row) : null,
								counters: counted ? sums(row.contributions) : null,
								...(logged
									? {
											applied: sortedStrings(HashMap.keys(row.contributions)),
											undone: sortedStrings(row.undone),
										}
									: {}),
							})
				})
			)
		),
		byTableAndKey
	)

const stampJson = (s: Stamp) => ({ at: s.at.epochMilliseconds, event: s.event })

/**
 * The whole state, hidden parts included (shadow groups, tombstones, writes
 * under a tombstone): what the permutation law compares.
 */
export const state = (model: Model) =>
	Arr.sort(
		Arr.flatMap(Arr.fromIterable(model), ([table, tableRows]) =>
			Arr.map(Arr.fromIterable(tableRows), ([key, row]) => ({
				table,
				key,
				groups: Arr.sort(
					Arr.map(
						Arr.fromIterable(row.groups),
						([g, w]) => [g, stampJson(w.stamp), w.set] as const
					),
					Order.mapInput(Order.String, (e: readonly [string, unknown, unknown]) => e[0])
				),
				insert: Option.getOrNull(
					Option.map(row.insert, (i) => ({ stamp: stampJson(i.stamp), values: i.values }))
				),
				tombstone: Option.getOrNull(Option.map(row.tombstone, stampJson)),
				contributions: Arr.sort(
					Arr.map(Arr.fromIterable(row.contributions), ([e, add]) => [e, add] as const),
					Order.mapInput(Order.String, (e: readonly [string, unknown]) => e[0])
				),
				undone: sortedStrings(row.undone),
			}))
		),
		byTableAndKey
	)
