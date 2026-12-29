/** The Postgres store's options. */
import type { RetentionOptions, Wake } from "causalog/store"
import { Duration, Effect } from "effect"

/**
 * A partial expression index on one payload field of one tag ({@link payloadFieldIndexOf}).
 *
 * @since 0.1.0
 * @public
 */
export interface PayloadIndex {
	readonly tag: string
	readonly field: string
}

/**
 * The Postgres store's options: the table and its schema, the payload indexes and the queue (its layout), and how
 * the live machinery runs.
 *
 * @since 0.1.0
 * @public
 */
export interface PostgresStoreOptions extends RetentionOptions {
	readonly tableName?: string
	/**
	 * The schema the store's tables live in. The store names its tables
	 * unqualified, so they are created and read in the first schema of the
	 * client's `search_path`; set this to that schema (for example a client
	 * with `startupParameters: { search_path: "events" }` and `schema:
	 * "events"`). The store reads the catalog of this schema to decide which
	 * columns its migration adds. Defaults to `"public"`.
	 */
	readonly schema?: string
	/**
	 * Interval at which the shared LISTEN connection is proactively cycled
	 * to prevent silent TCP disconnects from intermediate network appliances.
	 * Defaults to 30 minutes.
	 */
	readonly listenCycleInterval?: Duration.Input
	/**
	 * Live subscriptions rescan the store at least this often, whether or not
	 * a NOTIFY arrived: the safety net for lost notifications. Defaults to 5
	 * seconds.
	 */
	readonly livePollInterval?: Duration.Input
	/**
	 * Last resort for a sequence gap whose writer never finishes: after this
	 * long the frontier skips it anyway (with a warning). Gaps whose writers
	 * have finished (rollbacks, numbers burned by converged inserts) are
	 * skipped as soon as that is known. Defaults to 10 seconds.
	 */
	readonly gapTimeout?: Duration.Input
	/**
	 * Warn when a live subscription has not advanced for this long while the
	 * store has moved past it. Defaults to 2 minutes.
	 */
	readonly stallWarnAfter?: Duration.Input
	/**
	 * Events whose added backlinks the store keeps in memory once loaded or
	 * derived; the least recently used are dropped past it and read from the
	 * side table again. Defaults to 10 000
	 * (`DEFAULT_MIGRATION_CACHE_CAPACITY`).
	 */
	readonly backlinkMigrationCacheCapacity?: number
	/**
	 * Runs after the commit of an append that inserted at least one event
	 * (the outermost transaction's commit when nested), with its signal: the
	 * append's last position and the tags it stored. A host without a
	 * listener tells its drains here, usually `wake.notify` of a `Wake`
	 * (`causalog/store`). Never fails the append: a failure or a defect of
	 * the hook is logged.
	 */
	readonly onAppended?: (signal: Wake.Signal) => Effect.Effect<void>
	/**
	 * Partial expression indexes on one payload field of one tag, for lookups
	 * by that field (a command input decoding a wire id into the event it
	 * names): `(payload->>'<field>') WHERE tag = '<tag>'`, named
	 * {@link payloadFieldIndexOf}. Built by `Postgres.migrate` or a layer that migrates, outside a
	 * transaction (CONCURRENTLY on a table with rows), and never dropped: an
	 * index left out of the list stays until dropped by hand. The query must
	 * spell the key as literal SQL for the planner to match it. Defaults to
	 * none.
	 */
	readonly payloadIndexes?: ReadonlyArray<PayloadIndex>
	/**
	 * The layout keeps the outbound sync queue: a `<table>_sync_status` side
	 * table with one row per locally appended event not yet marked synced,
	 * written in the append's transaction (B7). Only a store that pushes its own
	 * appends somewhere needs it, and `Postgres.layerQueue` provides `SyncQueue`
	 * over it; the other layers write the rows and provide no `SyncQueue`.
	 * `false` (the default): no side table, no row per append, and
	 * `SyncStatus.syncProgress` counts every event as received. A side table
	 * left by an earlier build is neither read nor dropped. It is part of the
	 * layout, so `Postgres.migrate`, `Postgres.describe` and the layers take
	 * the same value (`Postgres.options`).
	 */
	readonly syncQueue?: boolean
}

/**
 * What `Postgres.layer`, `Postgres.layerQueue`, `Postgres.layerReader` and
 * `Postgres.layerWriter` take: the store's options and how the layer treats
 * the layout.
 *
 * @since 0.1.0
 * @public
 */
export interface PostgresLayerOptions extends PostgresStoreOptions {
	/**
	 * `"migrate"` (the default): the layer brings the database to this build's
	 * layout as it starts (the numbered steps, the indexes, the side tables),
	 * then backfills the added backlinks of older events in the background.
	 * `"check"`: the layer runs no DDL and no backfill; it waits until the
	 * database holds this build's layout, as the deploy step's
	 * `Postgres.migrate` leaves it, for services that are not members of the
	 * store's owner role. It waits about two minutes, then fails with
	 * `StoreLayoutNotMigrated` (and at once with `StoreLayoutTooNew` for a
	 * newer layout).
	 */
	readonly layout?: "migrate" | "check"
}
