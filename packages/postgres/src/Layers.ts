/**
 * The Postgres store's layers, as `@causalog/postgres` exports them (`Postgres.layer`,
 * `Postgres.readerLayer`, `Postgres.writerLayer`): the whole store, and its standalone reader and writer.
 */
import { PgClient } from "@effect/sql-pg"
import { allSyncPorts, coreOf, sequencedOf, storeLayer } from "causalog/internal"
import type {
	DeviceLedger,
	QuarantineStore,
	SequencedPrunableServices,
	SyncedStoreServices,
	SyncInbox,
	SyncStatus,
} from "causalog/internal"
import { Context, Effect, Layer, Scope } from "effect"
import { EventStore } from "causalog"
import {
	EventStoreReader,
	EventStoreSchemaPendingError,
	EventStoreWriter,
	projectLayer,
	readerOf,
	ReducerSql,
	Sequenced,
	StoreLayoutTooNew,
	writerOf,
} from "causalog/store"
import type { SealedEventRegistry } from "causalog/store"
import type * as SqlError from "effect/sql/SqlError"
import type { PostgresStoreOptions } from "./Options.js"
import { make } from "./Store.js"

/** Why the Postgres store's layer fails to build. */
type LayerError = SqlError.SqlError | EventStoreSchemaPendingError | StoreLayoutTooNew

/**
 * The Postgres store's layer: `EventStore`, its reader and writer views,
 * `Sequenced`, `Prunable`, `SyncInbox`, `SyncStatus`, `DeviceLedger` and `QuarantineStore`, all from one
 * instance; with `trackPending: true`, also `SyncQueue`.
 */
export function layer(
	registry: SealedEventRegistry,
	options: PostgresStoreOptions & { readonly trackPending: true }
): Layer.Layer<SyncedStoreServices, LayerError, PgClient.PgClient>
export function layer(
	registry: SealedEventRegistry,
	options?: PostgresStoreOptions
): Layer.Layer<
	SequencedPrunableServices | SyncInbox | SyncStatus | DeviceLedger | QuarantineStore,
	LayerError,
	PgClient.PgClient
>
export function layer(
	registry: SealedEventRegistry,
	options?: PostgresStoreOptions
): Layer.Layer<SyncedStoreServices, LayerError, PgClient.PgClient> {
	const trackPending = options?.trackPending ?? false
	return storeLayer<SyncedStoreServices, LayerError, PgClient.PgClient | Scope.Scope>(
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
): Layer.Layer<
	EventStoreReader | Sequenced,
	SqlError.SqlError | EventStoreSchemaPendingError | StoreLayoutTooNew,
	PgClient.PgClient
> =>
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
) =>
	projectLayer(
		Layer.effect(EventStore, Effect.map(make(registry, options), coreOf)),
		EventStore,
		EventStoreWriter,
		writerOf
	)
