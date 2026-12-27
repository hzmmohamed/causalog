/**
 * The Postgres store, as `@causalog/postgres` exports it (`Postgres.*`): its layers (`layer`, `layerQueue`,
 * `layerServerless`, `layerReader`, `layerWriter`, `layerTest`) and its layout steps (`migrate`, `layout`,
 * `describe`) over one options value (`options`).
 */
import { PgClient } from "@effect/sql-pg"
import { allSyncPorts, coreOf, sequencedOf, storeLayer } from "causalog/internal"
import type { SyncQueue } from "causalog/sync-ports"
import { Context, Effect, Layer, Scope } from "effect"
import { EventStore } from "causalog"
import {
	EventStoreReader,
	StoreLayoutNotMigrated,
	EventStoreWriter,
	Sequenced,
	StoreLayoutTooNew,
} from "causalog/store"
import { projectLayer, readerOf, ReducerSql, writerOf } from "causalog/store/authoring"
import type { SealedEventRegistry, Store } from "causalog/store"
import type { StorageFailure } from "causalog"
import type * as SqlError from "effect/sql/SqlError"
import { longRunning } from "./Config.js"
import type { StoreStart } from "./Config.js"
import type { PostgresLayerOptions, PostgresStoreOptions } from "./Options.js"
import { describeLayout } from "./Schema.js"
import type { Layout } from "./Schema.js"
import { make } from "./Store.js"
import { applyLayout, readLayout } from "./StoreSchema.js"
import type { LayoutOptions, Migrated, StoredLayout } from "./StoreSchema.js"

export type { Layout, LayoutObject } from "./Schema.js"
export type { LayoutOptions, Migrated, StoredLayout } from "./StoreSchema.js"
export type { PayloadIndex, PostgresLayerOptions as LayerOptions } from "./Options.js"

/**
 * Why the Postgres store's layers fail to build: a statement of its own failed (a `StorageFailure`, named by the
 * driver's error: `StorageUnreachable` when the server cannot be reached), a layout not migrated yet
 * (`StoreLayoutNotMigrated`), or a layout newer than this build knows (`StoreLayoutTooNew`).
 */
export type LayerError = StorageFailure | StoreLayoutNotMigrated | StoreLayoutTooNew

/** The services of a store layer without the outbound queue: `SyncInbox` and `SyncStatus`, no `SyncQueue`. */
const hubPorts = { queue: false, inbox: true, status: true } as const

const hubLayer = (registry: SealedEventRegistry, options: PostgresStoreOptions | undefined, start: StoreStart) =>
	storeLayer<Store.Hub, LayerError, PgClient.PgClient | Scope.Scope>(make(registry, options, start), hubPorts)

/**
 * The options value the deploy step and the layers share: what `Postgres.migrate` and `Postgres.describe` read of
 * it (the table, its schema, the payload indexes, `syncQueue`) decides the layout, and the layers read the rest.
 * It keeps `syncQueue: true` in its type, so {@link layerQueue} takes it.
 *
 * ```ts
 * const options = Postgres.options({ tableName: "shipping_events", syncQueue: true })
 * yield* Postgres.migrate(options) // the deploy step
 * Postgres.layerQueue(registry, { ...options, layout: "check" }) // the service
 * ```
 */
export const options = <const O extends PostgresStoreOptions>(
	options: O
): PostgresStoreOptions & Pick<O, Extract<keyof O, "syncQueue">> => options

/**
 * The Postgres store's layer: a hub's store ({@link Store.Hub}: `EventStore`, its reader and writer views,
 * `Sequenced`, `Prunable`, the alias table, `SyncInbox`, `SyncStatus`, `DeviceLedger` and `QuarantineStore`),
 * all from one instance. It provides no `SyncQueue`, even over a layout that keeps the queue (`syncQueue: true`):
 * {@link layerQueue} does.
 *
 * It migrates the layout as it starts, unless `layout: "check"` makes it wait for the deploy step's
 * {@link migrate}; it runs the live machinery (the LISTEN connection, the frontier's poll) for `subscribe`.
 */
export const layer = (
	registry: SealedEventRegistry,
	options?: PostgresLayerOptions
): Layer.Layer<Store.Hub, LayerError, PgClient.PgClient> => hubLayer(registry, options, longRunning(options?.layout))

/**
 * `unknown` when a form of `O` keeps the queue (`syncQueue: true`), else `never`: {@link layerQueue} refuses
 * options whose layout has no queue.
 */
type KeepsQueue<O> = O extends { readonly syncQueue: true } ? unknown : never

/**
 * The Postgres store with its outbound queue: {@link layer}'s services and `SyncQueue`, for a store that pushes
 * its own appends somewhere. Its options say `syncQueue: true` (as {@link options} keeps it), the layout that
 * holds the `<table>_sync_status` side table.
 *
 * The parameter accepts any union of options in which one member keeps `syncQueue: true` (a value picked between
 * two options values, say), and refuses a single value without it. The layer always keeps the queue: given a value
 * without it and `layout: "check"`, over a table migrated without the queue, its build succeeds and an append
 * fails, since the `<table>_sync_status` side table it writes is missing.
 */
export const layerQueue = <const O extends PostgresLayerOptions>(
	registry: SealedEventRegistry,
	options: O & KeepsQueue<O>
): Layer.Layer<Store.Hub | SyncQueue, LayerError, PgClient.PgClient> =>
	storeLayer<Store.Hub | SyncQueue, LayerError, PgClient.PgClient | Scope.Scope>(
		make(registry, { ...options, syncQueue: true }, longRunning(options.layout)),
		allSyncPorts
	)

/**
 * The Postgres store for short-lived hosts that only append and read by sequence (a serverless function: a read
 * API, a sync server, a projector drain): {@link layer}'s services, without its machinery. It runs no DDL, no
 * backfill, no LISTEN and no poll, and does not check the layout at start: its build fails with
 * `StoreLayoutNotMigrated` until the deploy step's {@link migrate} has run. `subscribe` dies, and
 * `Sequenced.head` is the highest sequence number (a step reads a committed token, which is settled without a
 * frontier), its `changes` emitting it once.
 */
export const layerServerless = (
	registry: SealedEventRegistry,
	options?: PostgresStoreOptions & { readonly layout?: never }
): Layer.Layer<Store.Hub, LayerError, PgClient.PgClient> =>
	hubLayer(registry, options, { liveMachinery: false, layout: "trust", backfill: false })

/**
 * Standalone read-side layer: `EventStoreReader` and `Sequenced` over an event
 * store instance of its own on the same database. It reads what any writer on
 * that database committed, and hears it through the database's notifications.
 * Use {@link layer} instead when reads and writes coexist in one process.
 */
export const layerReader = (
	registry: SealedEventRegistry,
	options?: PostgresLayerOptions
): Layer.Layer<EventStoreReader | Sequenced, LayerError, PgClient.PgClient> =>
	Layer.effectContext(
		Effect.map(make(registry, options, longRunning(options?.layout)), (instance) =>
			Context.make(EventStoreReader, readerOf(instance)).pipe(
				Context.add(Sequenced, sequencedOf(instance)),
				// Not in the layer's type: `Queries.run` looks for it.
				(context) =>
					instance.reducerSql === undefined
						? context
						: (Context.add(context, ReducerSql, instance.reducerSql) as typeof context)
			)
		)
	)

/**
 * Standalone write-side layer. Creates its own event store instance over the
 * same database.
 * Use {@link layer} instead when reads and writes coexist in one process.
 */
export const layerWriter = (
	registry: SealedEventRegistry,
	options?: PostgresLayerOptions
): Layer.Layer<EventStoreWriter, LayerError, PgClient.PgClient> =>
	projectLayer(
		Layer.effect(EventStore, Effect.map(make(registry, options, longRunning(options?.layout)), coreOf)),
		EventStore,
		EventStoreWriter,
		writerOf
	)

/**
 * The Postgres store for tests, on the table `options.tableName`: a function from a registry to a layer that
 * builds the store and then **deletes every row of that table**, so each build starts empty. Use a table of
 * its own for it. `Verify.stores` and `Verify.model`'s `stores` take it
 * (`stores: [Postgres.layerTest({ tableName: "verify_events" })]`), and its `storeName` names it in their
 * report. Needs a `PgClient`.
 */
export const layerTest = (
	options: PostgresLayerOptions & { readonly tableName: string }
): ((registry: SealedEventRegistry) => Layer.Layer<Store.Hub, LayerError, PgClient.PgClient>) & { readonly storeName: string } =>
	Object.assign(
		(registry: SealedEventRegistry) =>
			layer(registry, options).pipe(
				Layer.tap(() =>
					Effect.gen(function* () {
						const sql = yield* PgClient.PgClient
						yield* sql`DELETE FROM ${sql(options.tableName)}`
					}).pipe(Effect.orDie)
				)
			),
		{ storeName: `Postgres (${options.tableName})` }
	)

/**
 * The objects a Postgres store with these options owns and the hash of its layout, without a database: what a
 * deployment manifest records (`Deployment.manifest(model, { store: Postgres.describe(options) })`) and
 * `Causalog.StoreSchema` diffs. Every name is derived from the table name; equal hashes, equal layout.
 */
export const describe = (options?: LayoutOptions): Layout => describeLayout(options)

/**
 * What the database holds of the store with these options: its recorded layout (0 for a database with no store)
 * and the DDL hash {@link migrate} stamped last. Reads only.
 */
export const layout = (options?: LayoutOptions): Effect.Effect<StoredLayout, SqlError.SqlError, PgClient.PgClient> =>
	readLayout(options)

/**
 * The deploy step: brings the database to this build's layout for the store with these options (the numbered
 * steps, the indexes, the side tables), then stamps {@link describe}'s hash. It refuses a newer recorded layout
 * (`StoreLayoutTooNew`, naming both versions) before writing anything, and running it again applies nothing.
 *
 * With `{ backfill: registry }` it then materialises, to the end, the backlinks `registry` added
 * (`addBacklink`) to events stored before them, in the `<table>_backlink_migrations` side table (resumable: a
 * watermark per migrated tag lives in the schema-meta table). Reads derive missing rows either way. A layer
 * that migrates runs the same backfill in the background; one that checks the layout, and the serverless one,
 * run none.
 */
export const migrate = (
	options?: PostgresStoreOptions,
	steps?: { readonly backfill?: SealedEventRegistry }
): Effect.Effect<Migrated, SqlError.SqlError | LayerError, PgClient.PgClient> =>
	Effect.gen(function* () {
		const migrated = yield* applyLayout(options)
		const registry = steps?.backfill
		if (registry !== undefined) {
			yield* Effect.scoped(Effect.asVoid(make(registry, options, { liveMachinery: false, layout: "trust", backfill: true })))
		}
		return migrated
	})
