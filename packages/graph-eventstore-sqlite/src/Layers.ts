/** The SQLite store's layer, as `graph-eventstore-sqlite` exports it (`Sqlite.layer`). */
import * as SqlClient from "effect/sql/SqlClient"
import { StoreLayoutTooNew } from "graph-eventstore/store"
import type { SealedEventRegistry } from "graph-eventstore/store"
import { allSyncPorts, storeLayer } from "graph-eventstore/internal"
import type { SyncedStoreServices } from "graph-eventstore/internal"
import type * as SqlError from "effect/sql/SqlError"
import type { SqliteStoreOptions } from "./Options.js"
import { make } from "./Store.js"

/**
 * The SQLite store's layer: `EventStore`, its reader and writer views,
 * `Sequenced`, `Prunable` and the three sync ports, all from one instance.
 * Needs a `SqlClient`.
 */
export const layer = (
	registry: SealedEventRegistry,
	options?: SqliteStoreOptions
) => storeLayer<SyncedStoreServices, SqlError.SqlError | StoreLayoutTooNew, SqlClient.SqlClient>(make(registry, options), allSyncPorts)
