/**
 * A query's own accelerator (`docs/architecture/queries.md` §11): hand-written SQL that answers a `list` or
 * `reduce` fold on a SQL store, in place of reading the sources' events and folding them in process.
 *
 *     const ItemRows = Query.make("ItemRows", {
 *       …,
 *       fold: (f) => f.list((item) => ({ sku: item.payload.sku })),
 *       accelerate: Accelerate.sql((ctx) =>
 *         Effect.gen(function* () {
 *           const sql = yield* SqlClient.SqlClient
 *           return yield* sql.unsafe(`SELECT … FROM ${ctx.table} WHERE …`, [ctx.params.store])
 *         })
 *       ),
 *     })
 *
 * `Queries.run` calls it when the store has SQL (Postgres, SQLite), with the store's `SqlClient` in its context;
 * on any other store, or with `{ explain: true }`, the fold answers. The accelerator must give the fold's answer:
 * the same value, in the same order. A test proves it under `Queries.shadow()`, which answers by both and dies with
 * `ShadowReadDiffered` when they differ.
 *
 * @module
 *
 * @since 0.1.0
 * @public
 */
import type { Effect } from "effect"
import type { SqlClient } from "effect/sql"

import type { Position } from "./Position.js"

/**
 * The SQL dialect of a store's events table.
 *
 * @since 0.1.0
 * @public
 */
export type Dialect = "postgres" | "sqlite"

/**
 * What an accelerator is given for one run.
 *
 * @since 0.1.0
 * @public
 */
export interface Context<P = unknown> {
	/** The store's dialect: write the statement for it. */
	readonly dialect: Dialect
	/** The store's events table, as its name to put in a statement. */
	readonly table: string
	/** The query's parameters, decoded. */
	readonly params: P
	/** The frontier the answer is as of: the events at or before this store position. */
	readonly upTo: Position
	/**
	 * The frontier's sequence number: the events whose `sequence_number` is at most this. Bind it in the statement
	 * to bound what it reads, rather than reading `upTo`'s encoding.
	 */
	readonly upToSequence: number
}

/**
 * An accelerator: the query's answer computed in the store's SQL.
 *
 * @since 0.1.0
 * @public
 */
export interface Accelerator<A = unknown> {
	readonly _tag: "Accelerator"
	readonly kind: "sql"
	/** The answer for one run; it reads the store's `SqlClient`. A failure is a defect of the run. */
	readonly answer: (ctx: Context) => Effect.Effect<A, unknown, SqlClient.SqlClient>
}

/**
 * An accelerator in SQL: `ctx` names the store's dialect and events table, the run's parameters and its frontier
 * (`upTo`, and its sequence number `upToSequence`); the effect reads the store's `SqlClient` and returns the fold's answer.
 *
 * **Example** (Counting a book's loans in SQL)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { SqlClient } from "effect/sql"
 * import { Accelerate } from "causalog"
 * import { Filter, Id, Query } from "./library.js"
 *
 * const LoanCount = Query.make("LoanCount", {
 *   description: "How many times a book was lent.",
 *   params: { book: Id("BookAdded") },
 *   sources: ({ book }) => Filter.tag("BookLoaned").tracesTo(book, { via: "book" }),
 *   fold: (f) => f.reduce(0, (n: number) => n + 1),
 *   bound: { events: 10_000 },
 *   // SQLite only: Postgres has no `json_extract`, so a query run on both stores writes a statement per
 *   // `ctx.dialect`. On a store without SQL, or with `{ explain: true }`, the fold answers.
 *   accelerate: Accelerate.sql((ctx) =>
 *     Effect.gen(function* () {
 *       const sql = yield* SqlClient.SqlClient
 *       const [row] = yield* sql.unsafe<{ readonly n: number }>(
 *         `SELECT count(*) AS n FROM ${ctx.table} WHERE tag = 'BookLoaned' AND json_extract(backlinks, '$.book') = ?
 *          AND sequence_number <= ?`,
 *         // The frontier as a sequence number. `ctx.params` is untyped here, so the cast is not the guide's way
 *         // of naming ids: it only reads the parameter back.
 *         [(ctx.params as { readonly book: string }).book, ctx.upToSequence]
 *       )
 *       return row?.n ?? 0
 *     })
 *   ),
 * })
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const sql = <A, E = never>(
	answer: (ctx: Context) => Effect.Effect<A, E, SqlClient.SqlClient>
): Accelerator<A> => ({ _tag: "Accelerator", kind: "sql", answer })
