/** The SQLite store's layer, as `@causalog/sqlite` exports it (`Sqlite.layer`). */
import * as SqlClient from "effect/sql/SqlClient"
import { StoreLayoutTooNew } from "causalog/store"
import type { SealedEventRegistry } from "causalog/store"
import { allSyncPorts, storeLayer } from "causalog/internal"
import type { DeviceStoreServices } from "causalog/internal"
import type * as SqlError from "effect/sql/SqlError"
import type { SqliteStoreOptions } from "./Options.js"
import { make } from "./Store.js"

/**
 * The SQLite store's layer: `EventStore`, its reader and writer views,
 * `Sequenced`, `Prunable`, the three sync ports and the hub's backup-safe
 * watermark (`SyncWatermark`), all from one instance.
 * Needs a `SqlClient`.
 */
export const layer = (
	registry: SealedEventRegistry,
	options?: SqliteStoreOptions
) => storeLayer<DeviceStoreServices, SqlError.SqlError | StoreLayoutTooNew, SqlClient.SqlClient>(make(registry, options), allSyncPorts)
