/** The SQLite store's options. */
import type { RetentionOptions } from "causalog/store"

// Filter expressions compile to SQL in `SqliteFilterSql.ts` (T23): every
// field path and literal is a bound parameter, never text spliced into the
// query.

/**
 * What `Sqlite.layer` and `Sqlite.layerDurableObject` take: the table's name, the most parameters a statement
 * binds, and the retention options.
 *
 * @since 0.1.0
 * @public
 */
export interface SqliteStoreOptions extends RetentionOptions {
	readonly tableName?: string
	/**
	 * The most parameters one statement binds. Inserts and id lookups are
	 * chunked to stay under it. A read, a count, a subscription, the reducers'
	 * statement or an append's conflict check whose filter would bind more
	 * binds one instead: a JSON array of its values. Default
	 * {@link SQLITE_MAX_BOUND_PARAMETERS}, which no statement reaches in
	 * practice; a Cloudflare Durable Object needs 100
	 * (`Sqlite.layerDurableObject` sets it).
	 */
	readonly maxBoundParameters?: number
}
