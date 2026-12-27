/** The SQLite store's options. */
import type { RetentionOptions } from "causalog/store"

// Filter expressions compile to SQL in `SqliteFilterSql.ts` (T23): every
// field path and literal is a bound parameter, never text spliced into the
// query.

export interface SqliteStoreOptions extends RetentionOptions {
	readonly tableName?: string
	/**
	 * The most parameters one statement binds; inserts and id lookups are
	 * chunked to stay under it. Default {@link SQLITE_MAX_BOUND_PARAMETERS};
	 * a Cloudflare Durable Object needs 100 (`Sqlite.layerDurableObject` sets it).
	 */
	readonly maxBoundParameters?: number
}
