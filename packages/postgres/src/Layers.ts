/**
 * The Postgres store's layers, as `@causalog/postgres` exports them (`Postgres.layer`,
 * `Postgres.readerLayer`, `Postgres.writerLayer`): the whole store, and its standalone reader and writer.
 */
import { PgClient } from "@effect/sql-pg"
import { allSyncPorts, coreOf, sequencedOf, storeLayer } from "causalog/internal"
import type { SyncQueue } from "causalog/sync-ports"
import { Context, Effect, Layer, Scope } from "effect"
import { EventStore } from "causalog"
import {
	EventStoreReader,
	EventStoreSchemaPendingError,
	EventStoreWriter,
	Sequenced,
	StoreLayoutTooNew,
} from "causalog/store"
import { projectLayer, readerOf, ReducerSql, writerOf } from "causalog/store/authoring"
import type { SealedEventRegistry, Store } from "causalog/store"
import type { StorageFailure } from "causalog"
import type { PostgresStoreOptions } from "./Options.js"
import { make } from "./Store.js"

/**
 * Why the Postgres store's layers fail to build: a statement of its own failed (a `StorageFailure`, named by the
 * driver's error: `StorageUnreachable` when the server cannot be reached), a schema not applied yet
 * (`EventStoreSchemaPendingError`), or a layout newer than this build knows (`StoreLayoutTooNew`).
 */
export type LayerError = StorageFailure | EventStoreSchemaPendingError | StoreLayoutTooNew

/**
 * The Postgres store's layer: a hub's store ({@link Store.Hub}: `EventStore`, its reader and writer views,
 * `Sequenced`, `Prunable`, the alias table, `SyncInbox`, `SyncStatus`, `DeviceLedger` and `QuarantineStore`),
 * all from one instance; with `trackPending: true`, also `SyncQueue`.
 */
export function layer(
	registry: SealedEventRegistry,
	options: PostgresStoreOptions & { readonly trackPending: true }
): Layer.Layer<Store.Hub | SyncQueue, LayerError, PgClient.PgClient>
export function layer(
	registry: SealedEventRegistry,
	options?: PostgresStoreOptions
): Layer.Layer<Store.Hub, LayerError, PgClient.PgClient>
export function layer(
	registry: SealedEventRegistry,
	options?: PostgresStoreOptions
): Layer.Layer<Store.Hub | SyncQueue, LayerError, PgClient.PgClient> {
	const trackPending = options?.trackPending ?? false
	return storeLayer<Store.Hub | SyncQueue, LayerError, PgClient.PgClient | Scope.Scope>(
		make(registry, options),
		trackPending ? allSyncPorts : { queue: false, inbox: true, status: true }
	)
}

/**
 * Standalone read-side layer: `EventStoreReader` and `Sequenced` over an event
 * store instance of its own on the same database. It reads what any writer on
 * that database committed, and hears it through the database's notifications.
 * Use {@link layer} instead when reads and writes coexist in one process.
 */
export const readerLayer = (
	registry: SealedEventRegistry,
	options?: PostgresStoreOptions
): Layer.Layer<EventStoreReader | Sequenced, LayerError, PgClient.PgClient> =>
	Layer.effectContext(
		Effect.map(make(registry, options), (instance) =>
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
export const writerLayer = (
	registry: SealedEventRegistry,
	options?: PostgresStoreOptions
): Layer.Layer<EventStoreWriter, LayerError, PgClient.PgClient> =>
	projectLayer(
		Layer.effect(EventStore, Effect.map(make(registry, options), coreOf)),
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
	options: PostgresStoreOptions & { readonly tableName: string }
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
