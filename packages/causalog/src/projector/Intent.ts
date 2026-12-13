/**
 * Not exported by any published entry point (DR-15, T43): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 * @module
 */
import type * as SqlClient from "effect/sql/SqlClient"
import type * as Statement from "effect/sql/Statement"
import { DateTime, Order } from "effect"
import * as Arr from "effect/Array"
import type { Effect } from "effect"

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
 * write with the maximum stamp). `set` holds the group's columns; groups own
 * disjoint columns. `insert` holds insert-only columns (`created_at`,
 * `defined_by`): an upsert carrying them is a *creating* intent, and when two
 * create one row the one with the minimum stamp wins.
 *
 * An upsert without `insert` on a row nothing has created yet makes a shadow
 * row: its group writes are kept, hidden, and a later creating intent
 * completes the row (T36a). The emitter cannot store a shadow row yet and
 * counts it as a miss (T36b).
 */
export interface Upsert {
	readonly kind: "upsert"
	readonly table: TableName
	readonly key: Key
	readonly set: Values
	readonly stamp: Stamp
	readonly group: string
	readonly insert?: Values | undefined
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
 * tombstone revives the row; groups not written since read as unwritten.
 *
 * The algebra and `internal/ModelTable.ts` hold the tombstone. The emitter
 * still deletes causally (it removes the row, and prunes the upserts of the
 * same batch the delete dominates): equal to the tombstone only when the
 * delete is the key's last write by stamp and arrives after the creation. The
 * stored tombstone column is T36b.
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

/** What a restate's `run` receives: the batch's transaction. Lookups join in P0.5. */
export interface RestateContext {
	readonly sql: SqlClient.SqlClient
}

/**
 * Recompute a key (or a scope) from the rows: runs after the batch's data
 * intents, in the same transaction, once per `(table, key)`, and returns more
 * data intents.
 */
export interface Restate {
	readonly kind: "restate"
	readonly table: TableName
	readonly key: Key
	readonly run: (ctx: RestateContext) => Effect.Effect<ReadonlyArray<DataIntent>, unknown>
}

/**
 * An unbatched statement with the tables it writes declared, run in event
 * order with the batch flushed before and after it. Flagged in the metadata.
 */
export interface Raw {
	readonly kind: "raw"
	readonly sql: Statement.Statement<unknown>
	readonly writes: ReadonlyArray<TableName>
	readonly flagged: true
}

export type DataIntent = Upsert | Delta | Delete | Undo

export type Intent = DataIntent | Restate | Raw

export const upsert = (
	table: TableName,
	key: Key,
	set: Values,
	at: Stamp,
	options: { readonly group?: string | undefined; readonly insert?: Values | undefined } = {}
): Upsert => ({
	kind: "upsert",
	table,
	key,
	set,
	stamp: at,
	group: options.group ?? ROW_GROUP,
	insert: options.insert,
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

export const restate = (table: TableName, key: Key, run: Restate["run"]): Restate => ({
	kind: "restate",
	table,
	key,
	run,
})

export const raw = (
	sql: Statement.Statement<unknown>,
	options: { readonly writes: ReadonlyArray<TableName> }
): Raw => ({
	kind: "raw",
	sql,
	writes: options.writes,
	flagged: true,
})
