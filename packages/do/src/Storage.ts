/**
 * The port: the part of a Durable Object's `ctx.storage` that causalog calls. It has the platform's own shape, so
 * the object's storage is passed as it is, and the Node shim of `@causalog/do/testing` has the same shape.
 *
 * @since 0.1.0
 * @experimental
 */

/**
 * A value SQLite stores in a Durable Object: a blob comes back as an `ArrayBuffer`, an integer or a real as a
 * `number`.
 *
 * @since 0.1.0
 * @experimental
 */
export type SqlStorageValue = ArrayBuffer | string | number | null

/**
 * The rows of one statement: iterated as objects keyed by column, or read all at once (`toArray`), as the single row
 * (`one`, which throws unless there is exactly one), or as arrays of values in column order (`raw`).
 *
 * @since 0.1.0
 * @experimental
 */
export interface SqlStorageCursor<T extends Record<string, SqlStorageValue> = Record<string, SqlStorageValue>>
	extends Iterable<T> {
	/** The result's column names, in order. */
	readonly columnNames: Array<string>
	/** Every row, as objects keyed by column. */
	toArray(): Array<T>
	/** The only row: it throws when the statement gives no row or more than one. */
	one(): T
	/** The rows as arrays of values, in column order (two columns of one name both stay). */
	raw<U extends Array<SqlStorageValue> = Array<SqlStorageValue>>(): IterableIterator<U>
}

/**
 * `ctx.storage.sql`: runs one or more statements with their bound values (`?` placeholders), and tells the
 * database's size.
 * It refuses `BEGIN`, `COMMIT`, `ROLLBACK` and `SAVEPOINT`: a transaction is
 * {@link DurableObjectStorage.transactionSync}.
 *
 * @since 0.1.0
 * @experimental
 */
export interface SqlStorage {
	/**
	 * Runs `query`, one statement or several separated by `;`, with `bindings` bound to the last statement's `?`
	 * placeholders in order (a statement before it that has a placeholder is refused); the cursor holds the last
	 * statement's rows. A number is bound as a real, a boolean as its text (`"true"`), and an `ArrayBuffer` as a blob.
	 */
	exec<T extends Record<string, SqlStorageValue> = Record<string, SqlStorageValue>>(
		query: string,
		...bindings: Array<unknown>
	): SqlStorageCursor<T>
	/** The database's size in bytes. */
	readonly databaseSize: number
}

/**
 * The transaction `DurableObjectStorage.transaction` gives its function: `rollback()` discards what the function
 * wrote once it returns.
 *
 * @since 0.1.0
 * @experimental
 */
export interface DurableObjectTransaction {
	rollback(): void
}

/**
 * The part of a Durable Object's `ctx.storage` that causalog calls: its SQL, and its two transactions. A
 * SQLite-backed object's `ctx.storage` is one as it is.
 *
 * **Example** (Count the rows of a table)
 *
 * ```ts
 * import type { DurableObjectStorage } from "@causalog/do"
 *
 * export const countParcels = (storage: DurableObjectStorage): number =>
 *   storage.transactionSync(() => {
 *     storage.sql.exec("CREATE TABLE IF NOT EXISTS parcels (id TEXT PRIMARY KEY)")
 *     return storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM parcels").one().n
 *   })
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export interface DurableObjectStorage {
	/** The object's SQLite database. */
	readonly sql: SqlStorage
	/**
	 * Runs `closure` in a transaction and returns its value: what it wrote is kept when it returns, and discarded when
	 * it throws (the error comes out). One inside another discards only its own writes. Given a function that returns
	 * a promise, it commits when the promise is returned, so only what ran before the first `await` is in the
	 * transaction.
	 */
	transactionSync<T>(closure: () => T): T
	/**
	 * Runs the async `closure` in a transaction: what it wrote is kept when its promise resolves, and discarded when it
	 * rejects or calls `txn.rollback()`. An object runs one at a time: a second call made while one runs starts when the
	 * first has finished, so a rollback of one never discards the other's writes. A call made inside the closure nests
	 * in it, and two such calls that overlap run one after the other too. A statement run outside it during one of its `await`s is not queued, and is part of it.
	 */
	transaction<T>(closure: (txn: DurableObjectTransaction) => Promise<T>): Promise<T>
}
