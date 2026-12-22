/** The SQLite store's layer, as `@causalog/sqlite` exports it (`Sqlite.layer`). */
import { SqliteClient } from "@effect/sql-sqlite-node"
import type * as SqlClient from "effect/sql/SqlClient"
import { Layer } from "effect"
import type { SealedEventRegistry, Store, StoreLayoutTooNew } from "causalog/store"
import { allSyncPorts, storeLayer } from "causalog/internal"
import type * as SqlError from "effect/sql/SqlError"
import type { SqliteStoreOptions } from "./Options.js"
import { make } from "./Store.js"

/** Why the SQLite store's layer fails to build: the database's error, or a layout newer than this build knows. */
export type LayerError = SqlError.SqlError | StoreLayoutTooNew

/**
 * The SQLite store's layer: a device's store ({@link Store.Device}: `EventStore`, its reader and writer views,
 * `Sequenced`, `Prunable`, the alias table, the sync ports and the hub's backup-safe watermark, `SyncWatermark`),
 * all from one instance. Needs a `SqlClient`.
 */
export const layer = (
	registry: SealedEventRegistry,
	options?: SqliteStoreOptions
): Layer.Layer<Store.Device, LayerError, SqlClient.SqlClient> =>
	storeLayer<Store.Device, LayerError, SqlClient.SqlClient>(make(registry, options), allSyncPorts)

/**
 * The SQLite store for tests: a function from a registry to a layer that builds a new, empty store on an
 * in-memory database (`:memory:`) every time it is built, and needs nothing. `Verify.stores` and
 * `Verify.model`'s `stores` take it (`stores: [Sqlite.layerTest]`), and its `storeName` names it in their
 * report.
 */
export const layerTest: ((registry: SealedEventRegistry) => Layer.Layer<Store.Device, unknown>) & { readonly storeName: "SQLite" } =
	Object.assign(
		(registry: SealedEventRegistry) =>
			Layer.suspend(() => layer(registry).pipe(Layer.provide(SqliteClient.layer({ filename: ":memory:" })))),
		{ storeName: "SQLite" as const }
	)
