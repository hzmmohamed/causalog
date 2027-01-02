/** The SQLite store's options. */
import type { Effect } from "effect"
import type { RetentionOptions, Wake } from "causalog/store"

// Filter expressions compile to SQL in `SqliteFilterSql.ts` (T23): every
// field path and literal is a bound parameter, never text spliced into the
// query.

/**
 * What `Sqlite.layer` takes: the table's name, the most parameters a statement binds, the limits of the database
 * it runs on, the store's epoch, a hook after each commit, the size of its event cache, and the retention options.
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
	 * practice; a Cloudflare Durable Object needs 100 (`UnitStore.layer` of
	 * `@causalog/do` sets it).
	 */
	readonly maxBoundParameters?: number
	/**
	 * The largest row the database stores, in bytes: an event whose row would be larger is refused with
	 * `StorageRejected`, naming its tag, its size and this limit, before anything of the write is stored. Default: no
	 * limit but the database's own.
	 */
	readonly maxRowBytes?: number
	/**
	 * The most the database holds, in bytes: a write the database refuses as full (`SQLITE_FULL`) fails with
	 * `StorageRejected` naming this limit. Default: the failure names no limit.
	 */
	readonly maxDatabaseBytes?: number
	/**
	 * The store's epoch, part of every position it issues: a position issued under another epoch is refused with
	 * `PositionFromAnotherInstance`. Raise it after the database is restored to an earlier point, so that positions
	 * issued after that point, which name events the restore took away, are refused rather than read wrong. Default:
	 * none, the positions of the database as it is.
	 */
	readonly epoch?: number
	/**
	 * Runs after each commit that stored at least one event (an append, or a replicated insert), with the last
	 * position it stored and the tags of the events it stored; the events can be read when it runs. A hook that
	 * fails or dies does not fail the write: it is logged as a warning.
	 */
	readonly onAppended?: (signal: Wake.Signal) => Effect.Effect<void>
	/** How many stored events the store's cache keeps in memory. Default 10,000. */
	readonly cacheCapacity?: number
}
