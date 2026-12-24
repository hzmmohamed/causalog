/**
 * The intents that carry SQL: `restate`, a recompute that reads the
 * rows through the batch's `SqlClient`, and `raw`, a statement. The algebra
 * (`Intent.ts`, `Combine.ts`) sees them only through `RestateLike` and
 * `RawLike`: a restate is deduped per `(table, key)`, a raw splits the batch.
 *
 * Not exported by any published entry point (DR-15): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 * @module
 */
import type * as SqlClient from "effect/sql/SqlClient"
import type * as Statement from "effect/sql/Statement"
import type { Effect } from "effect"

import type * as Combine from "../../projection/src/Combine.js"
import type { DataIntent, Key, TableName } from "../../projection/src/Intent.js"

/** What a restate's `run` receives: the batch's transaction. Lookups join in P0.5. */
export interface RestateContext {
	readonly sql: SqlClient.SqlClient
}

/**
 * Recompute a key (or a scope) from the rows: runs after the batch's data
 * intents, in the same transaction, once per `(table, key)`, and returns more
 * data intents.
 */
export interface Restate extends Combine.RestateLike {
	readonly run: (ctx: RestateContext) => Effect.Effect<ReadonlyArray<DataIntent>, unknown>
}

/**
 * An unbatched statement with the tables it writes declared, run in event
 * order with the batch flushed before and after it. Flagged in the metadata.
 */
export interface Raw extends Combine.RawLike {
	readonly sql: Statement.Statement<unknown>
	readonly flagged: true
}

/** What a handler returns. */
export type Intent = DataIntent | Restate | Raw

/** A batch of handler intents, combined (`Combine.combine`). */
export type Batch = Combine.Batch<Restate, Raw>

export type Segment = Combine.Segment<Restate, Raw>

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
