/**
 * Per-key combining of a batch's intents (projector runtime plan P0.3;
 * findings F§8.2; closed in T36a).
 *
 * Postgres rejects a multi-row `INSERT … ON CONFLICT DO UPDATE` that hits one
 * row twice, and an `UPDATE … FROM unnest(…)` with two source rows for one
 * target applies one of them arbitrarily, so every data intent is combined per
 * `(table, key)` before emission.
 *
 * The combined parts of a key form a join-semilattice: `merge` is
 * associative, commutative and idempotent on data, so any permutation and any
 * batching of a multiset of intents combines to the same value. The algebra's
 * properties, named so reducers can map onto them:
 *
 * - **LWW upsert = max by stamp**, per stamp group; with `wins: "earliest"`
 *   min by stamp, and with a `rank` max (min) by `(rank, stamp)` (QL03b).
 * - **insert-once = min by stamp**: the insert-only columns come from the
 *   creating intent with the least stamp.
 * - **delta = sum once per event id**: the `add` vectors are kept per event;
 *   the same event twice counts once (an event contributes one vector per
 *   key, a precondition).
 * - **undo = remove once per event id**: drops the event's delta and stands,
 *   so the emission records the event as undone.
 * - **delete = stamped tombstone = max by stamp**: nothing is pruned here;
 *   the tombstone hides the upsert parts at or below it when the row is read
 *   (`internal/ModelTable.ts`), and the emitter stores it (`Tombstone.ts`,
 *   T36b). A table without tombstones (a counter table) deletes causally and
 *   prunes them itself (`pruneDeleted`).
 * - restate: deduped by `(table, key)`, ordered by the first requester (not
 *   part of the semilattice: it reads the rows).
 * - raw: never combined; it splits the batch into segments.
 *
 * Restates and raws carry SQL (`SqlIntent.ts`); combining sees them only as
 * `RestateLike` and `RawLike`, so this module imports only `effect` (T37).
 *
 * The one condition left is stated once: stamps are a total order and groups
 * own disjoint columns. Arrival order matters neither to the model nor to the
 * emitter on a tombstoned table, which stores shadow rows and tombstones
 * (`Tombstone.ts`, T36b).
 *
 * Not exported by any published entry point (DR-15, T43): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 */
import { Chunk, HashMap, HashSet, Match, Option, pipe } from "effect"
import * as Arr from "effect/Array"
import * as Order from "effect/Order"

import { keyString, RankOrder, stampLessThanOrEqualTo, stampMax, StampOrder } from "./Intent.js"
import type {
	AddVector,
	RankValue,
	Wins,
	DataIntent,
	EventId,
	Key,
	KeyString,
	Stamp,
	TableName,
	Values,
} from "./Intent.js"

// ============================================================================
// What combining needs of the intents that carry SQL (`SqlIntent.ts`)
// ============================================================================

/** A recompute of `(table, key)`: deduped per key, run after the segment's data. */
export interface RestateLike {
	readonly kind: "restate"
	readonly table: TableName
	readonly key: Key
}

/** An unbatched write of `writes`: never combined, it splits the batch into segments. */
export interface RawLike {
	readonly kind: "raw"
	readonly writes: ReadonlyArray<TableName>
}

// ============================================================================
// Combined shapes
// ============================================================================

export interface GroupWrite {
	readonly stamp: Stamp
	readonly set: Values
	/** Absent: `"latest"`. */
	readonly wins?: Wins | undefined
	readonly rank?: ReadonlyArray<RankValue> | undefined
}

export interface InsertPart {
	readonly stamp: Stamp
	readonly values: Values
}

export interface CombinedUpsert {
	readonly key: Key
	readonly groups: HashMap.HashMap<string, GroupWrite>
	readonly insert: Option.Option<InsertPart>
}

export interface CombinedDelta {
	readonly key: Key
	/** One `add` vector per contributing event, none of them undone in the batch. */
	readonly contributions: HashMap.HashMap<EventId, AddVector>
	/** Events whose contribution to this key is undone. */
	readonly undos: HashSet.HashSet<EventId>
}

export interface CombinedDelete {
	readonly key: Key
	readonly stamp: Stamp
}

export interface TableIntents {
	readonly upserts: HashMap.HashMap<KeyString, CombinedUpsert>
	readonly deltas: HashMap.HashMap<KeyString, CombinedDelta>
	readonly deletes: HashMap.HashMap<KeyString, CombinedDelete>
}

/** What a batch holds: intents in arrival order. */
export type BatchItem<Re extends RestateLike = RestateLike, Ra extends RawLike = RawLike> =
	| DataIntent
	| Re
	| Ra

export type Segment<Re extends RestateLike = RestateLike, Ra extends RawLike = RawLike> =
	| {
			readonly _tag: "Data"
			readonly tables: HashMap.HashMap<TableName, TableIntents>
			readonly restates: Chunk.Chunk<Re>
	  }
	| { readonly _tag: "Raw"; readonly raw: Ra }

export type DataSegment<Re extends RestateLike = RestateLike> = Extract<
	Segment<Re, never>,
	{ readonly _tag: "Data" }
>

export type Batch<Re extends RestateLike = RestateLike, Ra extends RawLike = RawLike> = ReadonlyArray<
	Segment<Re, Ra>
>

// ============================================================================
// Table-level merge
// ============================================================================

const emptyTable: TableIntents = {
	upserts: HashMap.empty(),
	deltas: HashMap.empty(),
	deletes: HashMap.empty(),
}

/** Drops the parts a delete stamped `at` dominates; `None` when nothing is left. */
const pruneUpsert = (upsert: CombinedUpsert, at: Stamp): Option.Option<CombinedUpsert> => {
	const groups = HashMap.filter(upsert.groups, (g) => !stampLessThanOrEqualTo(g.stamp, at))
	const insert = Option.filter(upsert.insert, (i) => !stampLessThanOrEqualTo(i.stamp, at))
	return HashMap.isEmpty(groups) && Option.isNone(insert)
		? Option.none()
		: Option.some({ key: upsert.key, groups, insert })
}

/**
 * The causal view of a combined table, for a table without tombstones (a
 * counter table, an unchecked one): every upsert part at or below its key's
 * delete stamp dropped, so the `DELETE` the emitter runs first is not undone
 * by an older write of the same batch.
 */
export const pruneDeleted = (intents: TableIntents): TableIntents => ({
	...intents,
	upserts: HashMap.reduce(intents.deletes, intents.upserts, (acc, d, k) =>
		HashMap.modifyAt(
			acc,
			k,
			Option.flatMap((upsert) => pruneUpsert(upsert, d.stamp))
		)
	),
})

/** A group write's place in its group's order: `(rank, stamp)`. */
const WriteOrder: Order.Order<GroupWrite> = Order.combine(
	Order.mapInput(RankOrder, (w: GroupWrite) => w.rank ?? []),
	Order.mapInput(StampOrder, (w: GroupWrite) => w.stamp)
)

/**
 * The winning write of a group: the greater `(rank, stamp)` (max by stamp
 * when there is no rank), or the lesser when the group's writes win
 * earliest. A total order, so the join is associative, commutative and
 * idempotent either way.
 */
export const winningGroupWrite = (a: GroupWrite, b: GroupWrite): GroupWrite =>
	(b.wins ?? a.wins) === "earliest"
		? Order.isLessThan(WriteOrder)(b, a)
			? b
			: a
		: Order.isGreaterThan(WriteOrder)(b, a)
			? b
			: a

/** The write with the greater stamp (max by stamp), as {@link winningGroupWrite} for a plain LWW group. */
export const laterGroupWrite = winningGroupWrite

/** The insert part with the lesser stamp (min by stamp: the creating intent). */
export const earlierInsert = (a: InsertPart, b: InsertPart): InsertPart =>
	Order.isLessThan(StampOrder)(b.stamp, a.stamp) ? b : a

const joinAt =
	<V>(f: (x: V, y: V) => V, value: V) =>
	(existing: Option.Option<V>): Option.Option<V> =>
		Option.some(
			Option.match(existing, { onNone: () => value, onSome: (current) => f(current, value) })
		)

const joinMap = <K, V>(a: HashMap.HashMap<K, V>, b: HashMap.HashMap<K, V>, f: (x: V, y: V) => V) =>
	HashMap.reduce(b, a, (acc, v, k) => HashMap.modifyAt(acc, k, joinAt(f, v)))

/** Per group the winning write. */
export const mergeGroups = (
	a: HashMap.HashMap<string, GroupWrite>,
	b: HashMap.HashMap<string, GroupWrite>
): HashMap.HashMap<string, GroupWrite> => joinMap(a, b, winningGroupWrite)

/** A group write as an upsert carries it: its order only when it is not plain LWW. */
export const groupWriteOf = (u: {
	readonly stamp: Stamp
	readonly set: Values
	readonly wins?: Wins | undefined
	readonly rank?: ReadonlyArray<RankValue> | undefined
}): GroupWrite => ({
	stamp: u.stamp,
	set: u.set,
	...(u.wins === undefined || u.wins === "latest" ? {} : { wins: u.wins }),
	...(u.rank === undefined || u.rank.length === 0 ? {} : { rank: u.rank }),
})

/** The creating intent's insert part: min by stamp. */
export const mergeInsert = (
	a: Option.Option<InsertPart>,
	b: Option.Option<InsertPart>
): Option.Option<InsertPart> =>
	Option.match(a, {
		onNone: () => b,
		onSome: (x) =>
			Option.some(Option.match(b, { onNone: () => x, onSome: (y) => earlierInsert(x, y) })),
	})

const mergeUpsert = (a: CombinedUpsert, b: CombinedUpsert): CombinedUpsert => ({
	key: a.key,
	groups: mergeGroups(a.groups, b.groups),
	insert: mergeInsert(a.insert, b.insert),
})

export interface Contributions {
	readonly contributions: HashMap.HashMap<EventId, AddVector>
	readonly undos: HashSet.HashSet<EventId>
}

/**
 * Contributions and undos of two sides: a union per event id, minus every
 * event either side undid. An event already counted keeps its vector (one
 * vector per event and key is the precondition that makes this commutative).
 */
export const mergeContributions = (a: Contributions, b: Contributions): Contributions => {
	const undos = HashSet.union(a.undos, b.undos)
	const added = HashMap.reduce(b.contributions, a.contributions, (acc, add, event) =>
		HashMap.has(acc, event) ? acc : HashMap.set(acc, event, add)
	)
	return {
		contributions: HashSet.reduce(undos, added, (acc, event) => HashMap.remove(acc, event)),
		undos,
	}
}

const mergeDelta = (a: CombinedDelta, b: CombinedDelta): CombinedDelta => ({
	key: a.key,
	...mergeContributions(a, b),
})

/**
 * The join of two tables' intents. Visits only `b`'s keys, so folding
 * singletons is linear in the batch. Commutative, associative, idempotent.
 */
export const mergeTable = (a: TableIntents, b: TableIntents): TableIntents => ({
	upserts: joinMap(a.upserts, b.upserts, mergeUpsert),
	deltas: joinMap(a.deltas, b.deltas, mergeDelta),
	deletes: joinMap(a.deletes, b.deletes, (x, y) => ({
		key: x.key,
		stamp: stampMax(x.stamp, y.stamp),
	})),
})

const singletonTable = (intent: DataIntent): TableIntents =>
	pipe(
		Match.value(intent),
		Match.discriminatorsExhaustive("kind")({
			upsert: (u): TableIntents => ({
				...emptyTable,
				upserts: HashMap.make([
					keyString(u.key),
					{
						key: u.key,
						groups: HashMap.make([u.group, groupWriteOf(u)]),
						insert: Option.map(Option.fromNullishOr(u.insert), (values) => ({
							stamp: u.stamp,
							values,
						})),
					},
				]),
			}),
			delta: (d): TableIntents => ({
				...emptyTable,
				deltas: HashMap.make([
					keyString(d.key),
					{ key: d.key, contributions: HashMap.make([d.event, d.add]), undos: HashSet.empty() },
				]),
			}),
			delete: (d): TableIntents => ({
				...emptyTable,
				deletes: HashMap.make([keyString(d.key), { key: d.key, stamp: d.stamp }]),
			}),
			undo: (u): TableIntents => ({
				...emptyTable,
				deltas: HashMap.make([
					keyString(u.key),
					{ key: u.key, contributions: HashMap.empty(), undos: HashSet.make(u.of) },
				]),
			}),
		})
	)

// ============================================================================
// Segments and batches
// ============================================================================

const restateId = (r: RestateLike): string => `${r.table}\u0000${keyString(r.key)}`

const mergeData = <Re extends RestateLike>(a: DataSegment<Re>, b: DataSegment<Re>): DataSegment<Re> => ({
	_tag: "Data",
	tables: HashMap.reduce(b.tables, a.tables, (acc, intents, table) =>
		HashMap.modifyAt(acc, table, (existing) =>
			Option.some(
				Option.match(existing, {
					onNone: () => intents,
					onSome: (current) => mergeTable(current, intents),
				})
			)
		)
	),
	restates: Chunk.reduce(b.restates, a.restates, (acc, r) =>
		Chunk.some(acc, (x) => restateId(x) === restateId(r)) ? acc : Chunk.append(acc, r)
	),
})

const isRaw = <Re extends RestateLike, Ra extends RawLike>(item: BatchItem<Re, Ra>): item is Ra =>
	item.kind === "raw"

const isRestate = <Re extends RestateLike, Ra extends RawLike>(
	item: BatchItem<Re, Ra>
): item is Re => item.kind === "restate"

const single = <Re extends RestateLike, Ra extends RawLike>(
	item: BatchItem<Re, Ra>
): Segment<Re, Ra> =>
	isRaw(item)
		? { _tag: "Raw", raw: item }
		: isRestate(item)
			? { _tag: "Data", tables: HashMap.empty(), restates: Chunk.of(item) }
			: dataOf(item as DataIntent)

const dataOf = <Re extends RestateLike>(intent: DataIntent): DataSegment<Re> => ({
	_tag: "Data",
	tables: HashMap.make([intent.table, singletonTable(intent)]),
	restates: Chunk.empty(),
})

/** `a` then `b`: the last segment of `a` and the first of `b` fuse when both are data. */
export const merge = <Re extends RestateLike, Ra extends RawLike>(
	a: Batch<Re, Ra>,
	b: Batch<Re, Ra>
): Batch<Re, Ra> =>
	Option.match(Option.all([Arr.last(a), Arr.head(b)]), {
		onNone: () => Arr.appendAll(a, b),
		onSome: ([last, first]) =>
			last._tag === "Data" && first._tag === "Data"
				? Arr.appendAll(Arr.append(Arr.dropRight(a, 1), mergeData(last, first)), Arr.drop(b, 1))
				: Arr.appendAll(a, b),
	})

/** The batch a list of intents combines to: its restates and raws keep their types. */
export type BatchOf<I extends BatchItem> = Batch<Extract<I, RestateLike>, Extract<I, RawLike>>

/** Combines a batch's intents, in arrival order, into segments. */
export const combine = <I extends BatchItem>(items: ReadonlyArray<I>): BatchOf<I> =>
	Arr.reduce(items, emptyBatch as BatchOf<I>, (acc, item) =>
		merge(acc, [single(item as BatchItem<Extract<I, RestateLike>, Extract<I, RawLike>>)])
	)

const emptyBatch: Batch<never, never> = []

/** The column sums a combined delta adds. */
const noSums: Readonly<Record<string, number>> = {}

export const sumContributions = (d: CombinedDelta): AddVector =>
	HashMap.reduce(d.contributions, noSums, (acc, add) =>
		Arr.reduce(Object.entries(add), acc, (sums, [column, n]) => ({
			...sums,
			[column]: (sums[column] ?? 0) + n,
		}))
	)

// ============================================================================
// A plain, ordered view of a batch (tests, logs, the metadata endpoint)
// ============================================================================

const sortedEntries = <V, R>(map: HashMap.HashMap<string, V>, f: (v: V) => R) =>
	Arr.sort(
		Arr.map(Arr.fromIterable(map), ([k, v]): readonly [string, R] => [k, f(v)]),
		Order.mapInput(Order.String, (entry: readonly [string, R]) => entry[0])
	)

const stampJson = (s: Stamp) => ({ at: s.at.epochMilliseconds, event: s.event })

export const describe = (batch: Batch): unknown =>
	Arr.map(batch, (segment) =>
		pipe(
			Match.value(segment),
			Match.tagsExhaustive({
				Raw: (s) => ({ raw: s.raw.writes }),
				Data: (s) => ({
					tables: sortedEntries(s.tables, (t) => ({
						upserts: sortedEntries(t.upserts, (u) => ({
							groups: sortedEntries(u.groups, (g) => ({
								stamp: stampJson(g.stamp),
								set: g.set,
								...(g.wins === undefined ? {} : { wins: g.wins }),
								...(g.rank === undefined ? {} : { rank: g.rank }),
							})),
							insert: Option.getOrNull(
								Option.map(u.insert, (i) => ({ stamp: stampJson(i.stamp), values: i.values }))
							),
						})),
						deltas: sortedEntries(t.deltas, (d) => ({
							contributions: sortedEntries(d.contributions, (add) => add),
							undos: Arr.sort(Arr.fromIterable(d.undos), Order.String),
						})),
						deletes: sortedEntries(t.deletes, (d) => stampJson(d.stamp)),
					})),
					restates: Arr.map(Chunk.toReadonlyArray(s.restates), restateId),
				}),
			})
		)
	)
