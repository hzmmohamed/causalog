/** The SQLite store's layer, as `@causalog/sqlite` exports it (`Sqlite.layer`). */
import type * as SqlClient from "effect/sql/SqlClient"
import type { Layer } from "effect"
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
