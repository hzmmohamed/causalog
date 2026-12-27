/** The SQLite store's layer, as `@causalog/sqlite` exports it (`Sqlite.layer`). */
import type * as SqlClient from "effect/sql/SqlClient"
import { Effect, Layer } from "effect"
import type { SealedEventRegistry, Store, StoreLayoutTooNew } from "causalog/store"
import { allSyncPorts, storeLayer } from "causalog/internal"
import type { StorageFailure } from "causalog"
import type { SqliteStoreOptions } from "./Options.js"
import { make } from "./Store.js"

/**
 * Why the SQLite store's layer fails to build: a statement of its own failed (a `StorageFailure`, named by the
 * driver's error), or the database holds a layout newer than this build knows.
 */
export type LayerError = StorageFailure | StoreLayoutTooNew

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
 * The SQLite store of a Cloudflare Durable Object: {@link layer} with `maxBoundParameters: 100`, the most
 * parameters a Durable Object's SQLite binds in one statement, so inserts and id lookups are chunked to fit. The
 * other options apply as they do to {@link layer}. Needs a `SqlClient` over the Durable Object's storage.
 */
export const layerDurableObject = (
	registry: SealedEventRegistry,
	options?: Omit<SqliteStoreOptions, "maxBoundParameters">
): Layer.Layer<Store.Device, LayerError, SqlClient.SqlClient> =>
	layer(registry, { ...options, maxBoundParameters: 100 })

/**
 * The Node SQLite driver, loaded when {@link layerTest} builds: this entry imports no Node built-in, so it bundles
 * for Cloudflare Workers, which have no `node:sqlite`. A specifier in a variable keeps bundlers from following it.
 */
const nodeDriver = "@effect/sql-sqlite-node"

/**
 * The SQLite store for tests: a function from a registry to a layer that builds a new, empty store on an
 * in-memory database (`:memory:`) every time it is built, and needs nothing. `Verify.stores` and
 * `Verify.model`'s `stores` take it (`stores: [Sqlite.layerTest]`), and its `storeName` names it in their
 * report. It runs on Node: it loads `@effect/sql-sqlite-node` (a peer dependency) when it builds.
 */
export const layerTest: ((registry: SealedEventRegistry) => Layer.Layer<Store.Device, unknown>) & { readonly storeName: "SQLite" } =
	Object.assign(
		(registry: SealedEventRegistry) =>
			Layer.unwrap(
				Effect.map(
					Effect.promise(() => import(/* @vite-ignore */ nodeDriver) as Promise<typeof import("@effect/sql-sqlite-node")>),
					({ SqliteClient }) => layer(registry).pipe(Layer.provide(SqliteClient.layer({ filename: ":memory:" })))
				)
			),
		{ storeName: "SQLite" as const }
	)
