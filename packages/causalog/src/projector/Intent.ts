/**
 * The intent algebra's data intents: what a handler writes, with no SQL in
 * them (T37). The two intents that carry SQL, `restate` (a recompute that
 * reads the rows) and `raw` (a statement), live in `SqlIntent.ts`; this
 * module, `Combine.ts` and `internal/ModelTable.ts` import only `effect`, so
 * a reducer (QL03b) or another renderer (QL06) can use the algebra without a
 * database client.
 *
 * Not exported by any published entry point (DR-15, T43): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 * @module
 */
import { DateTime, Order } from "effect"
import * as Arr from "effect/Array"

/** An event id. P0.8 narrows it to the registry's branded ids. */
export type EventId = string

export type TableName = string

/** A key column's value. Keys are compared through their canonical JSON. */
export type KeyValue = string | number | boolean | null

/** A row key: the table's primary-key columns and their values. */
export type Key = Readonly<Record<string, KeyValue>>

/** Canonical JSON of a key: keys sorted, so equal keys give equal strings. */
export type KeyString = string

/** Column values an upsert sets. */
export type Values = Readonly<Record<string, unknown>>

/** Numeric columns a delta adds to. */
export type AddVector = Readonly<Record<string, number>>

/**
 * The LWW stamp of a write: `(occurred_at, event id)`, a total order. Every
 * projector already orders by it.
 */
export interface Stamp {
	readonly at: DateTime.Utc
	readonly event: EventId
}

export const StampOrder: Order.Order<Stamp> = Order.combine(
	Order.mapInput(DateTime.Order, (s: Stamp) => s.at),
	Order.mapInput(Order.String, (s: Stamp) => s.event)
)

export const stampMax = Order.max(StampOrder)
export const stampMin = Order.min(StampOrder)
export const stampLessThanOrEqualTo = Order.isLessThanOrEqualTo(StampOrder)

/** The stamp of an event: its `occurredAt` and its id. */
export const stamp = (event: {
	readonly occurredAt: DateTime.Utc
	readonly id: EventId
}): Stamp => ({
	at: event.occurredAt,
	event: event.id,
})

/**
 * Which write of a stamp group wins (QL03b, `reducers.md` §5.5): the greatest
 * `(rank, stamp)` (`"latest"`, last-writer-wins) or the least (`"earliest"`,
 * first-writer-wins). Both are a max in some total order, so the laws hold
 * either way. A group always takes one of them: every write of a group carries
 * the same `wins` and a rank of the same length (a declared table names both,
 * `Declaration.LwwGroup`).
 */
export type Wins = "latest" | "earliest"

/** A scalar compared before the stamp within a group (`min`, `max`): ordered as {@link compareRankValues}. */
export type RankValue = string | number | boolean | DateTime.Utc

const rankTypeOrder = (v: RankValue): number =>
	typeof v === "boolean" ? 0 : typeof v === "number" ? 1 : typeof v === "string" ? 2 : 3

/** Strings by Unicode code point (what Postgres' `COLLATE "C"` gives for UTF-8), not by UTF-16 unit. */
const compareCodePoints = (a: string, b: string): number => {
	let i = 0
	let j = 0
	while (i < a.length && j < b.length) {
		const x = a.codePointAt(i) ?? 0
		const y = b.codePointAt(j) ?? 0
		if (x !== y) return x < y ? -1 : 1
		i += x > 0xffff ? 2 : 1
		j += y > 0xffff ? 2 : 1
	}
	return i < a.length ? 1 : j < b.length ? -1 : 0
}

/** Rank values: numbers numerically, strings by code point, `false < true`, `DateTime` by instant. */
export const compareRankValues = (a: RankValue, b: RankValue): number => {
	const ta = rankTypeOrder(a)
	const tb = rankTypeOrder(b)
	if (ta !== tb) return ta < tb ? -1 : 1
	if (typeof a === "number" && typeof b === "number") return a < b ? -1 : a > b ? 1 : 0
	if (typeof a === "string" && typeof b === "string") return compareCodePoints(a, b)
	if (typeof a === "boolean" && typeof b === "boolean") return a === b ? 0 : a ? 1 : -1
	const d = DateTime.toEpochMillis(a as DateTime.Utc) - DateTime.toEpochMillis(b as DateTime.Utc)
	return d < 0 ? -1 : d > 0 ? 1 : 0
}

/** Two ranks, element by element (a shorter one first on a common prefix). */
export const RankOrder: Order.Order<ReadonlyArray<RankValue>> = (a, b) => {
	for (let i = 0; i < Math.min(a.length, b.length); i++) {
		const c = compareRankValues(a[i]!, b[i]!)
		if (c !== 0) return c < 0 ? -1 : 1
	}
	return a.length < b.length ? -1 : a.length > b.length ? 1 : 0
}

/** The group an upsert without `group` belongs to: the whole row is one group. */
export const ROW_GROUP = "row"

export const keyString = (key: Key): KeyString =>
	JSON.stringify(
		Arr.sort(
			Object.entries(key),
			Order.mapInput(Order.String, ([k]: readonly [string, KeyValue]) => k)
		)
	)

/**
 * Last-writer-wins by stamp, per attribute group (the group's value is the
 * write with the maximum stamp, whole: a column of the group it leaves out
 * reads empty). `set` holds the group's columns; groups own disjoint columns,
 * which a declared table names (`Declaration.LwwGroup`, T36c). `insert` holds insert-only columns (`created_at`,
 * `defined_by`): an upsert carrying them is a *creating* intent, and when two
 * create one row the one with the minimum stamp wins.
 *
 * An upsert without `insert` on a row nothing has created yet makes a shadow
 * row: its group writes are kept, hidden, and a later creating intent
 * completes the row (T36a). The emitter stores it on a tombstoned table,
 * hidden by the row view (`Tombstone.ts`, T36b).
 */
export interface Upsert {
	readonly kind: "upsert"
	readonly table: TableName
	readonly key: Key
	readonly set: Values
	readonly stamp: Stamp
	readonly group: string
	readonly insert?: Values | undefined
	/** Which write of the group wins; absent is `"latest"` (QL03b). */
	readonly wins?: Wins | undefined
	/**
	 * Compared before the stamp within the group (`min`/`max`, QL03b): the
	 * winner is the greatest (`latest`) or least (`earliest`) `(rank, stamp)`.
	 * A declared table names the columns of `set` that hold it
	 * (`LwwGroup.rank`), and the emitter compares those.
	 */
	readonly rank?: ReadonlyArray<RankValue> | undefined
}

/**
 * Adds to numeric columns. Applied exactly once per event and key: a second
 * delta from the same event on the same key is a duplicate and is ignored, so
 * an event contributes one `add` vector per key.
 */
export interface Delta {
	readonly kind: "delta"
	readonly table: TableName
	readonly key: Key
	readonly add: AddVector
	readonly event: EventId
}

/**
 * Removes the row as a stamped tombstone: the row's tombstone is the maximum
 * delete stamp, and every upsert part (group write, insert part) stamped at or
 * below it is hidden, in any arrival order. A write stamped after the
 * tombstone revives the row; groups not written since read as unwritten:
 * stamp `(-infinity, '')`, columns empty (default or null), whichever group
 * or creating intent revived it (T36c).
 *
 * The algebra, `internal/ModelTable.ts` and the emitter (`Tombstone.ts`,
 * T36b: the `__deleted` columns) hold the tombstone. A table without
 * tombstones (a counter table) still deletes causally.
 */
export interface Delete {
	readonly kind: "delete"
	readonly table: TableName
	readonly key: Key
	readonly stamp: Stamp
}

/** Subtracts what the delta of event `of` contributed to the key (phase 1 emission). */
export interface Undo {
	readonly kind: "undo"
	readonly table: TableName
	readonly key: Key
	readonly of: EventId
}

/** The intents the algebra combines (`Combine.ts`) and models (`internal/ModelTable.ts`). */
export type DataIntent = Upsert | Delta | Delete | Undo

export const upsert = (
	table: TableName,
	key: Key,
	set: Values,
	at: Stamp,
	options: {
		readonly group?: string | undefined
		readonly insert?: Values | undefined
		readonly wins?: Wins | undefined
		readonly rank?: ReadonlyArray<RankValue> | undefined
	} = {}
): Upsert => ({
	kind: "upsert",
	table,
	key,
	set,
	stamp: at,
	group: options.group ?? ROW_GROUP,
	insert: options.insert,
	...(options.wins === undefined || options.wins === "latest" ? {} : { wins: options.wins }),
	...(options.rank === undefined || options.rank.length === 0 ? {} : { rank: options.rank }),
})

/**
 * A row created once and never updated (`INSERT … ON CONFLICT DO NOTHING`):
 * an upsert with an insert part and nothing in its group. On a table that
 * does not declare the group, the group writes nothing.
 */
export const insert = (table: TableName, key: Key, values: Values, at: Stamp): Upsert =>
	upsert(table, key, {}, at, { insert: values })

export const delta = (table: TableName, key: Key, add: AddVector, event: EventId): Delta => ({
	kind: "delta",
	table,
	key,
	add,
	event,
})

/** `delete` is a reserved word; `del` builds a delete intent. */
export const del = (table: TableName, key: Key, at: Stamp): Delete => ({
	kind: "delete",
	table,
	key,
	stamp: at,
})

export const undo = (table: TableName, key: Key, of: EventId): Undo => ({
	kind: "undo",
	table,
	key,
	of,
})
