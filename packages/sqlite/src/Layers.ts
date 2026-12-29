/**
 * The SQLite store, as `@causalog/sqlite` exports it (`Sqlite.*`): its layer (`layer`), the Durable Object's
 * (`layerDurableObject`) and the one for tests (`layerTest`).
 *
 * @since 0.1.0
 * @public
 */
import type * as SqlClient from "effect/sql/SqlClient"
import { Effect, Layer } from "effect"
import type { Store, StoreLayoutTooNew } from "causalog/store"
import type { Registry } from "causalog"
import { allSyncPorts, storeLayer } from "causalog/internal"
import type { StorageFailure } from "causalog"
import type { SqliteStoreOptions } from "./Options.js"
import { make } from "./Store.js"

/**
 * Why the SQLite store's layer fails to build: a statement of its own failed (a `StorageFailure`, named by the
 * driver's error), or the database holds a layout newer than this build knows.
 *
 * @since 0.1.0
 * @public
 */
export type LayerError = StorageFailure | StoreLayoutTooNew

/**
 * The SQLite store's layer: a device's store ({@link Store.Device}: `EventStore`, its reader and writer views,
 * `Sequenced`, `Prunable`, the alias table, the sync ports and the hub's backup-safe watermark, `SyncWatermark`),
 * all from one instance. Needs a `SqlClient`.
 *
 * **Example** (A device's store in a SQLite file)
 *
 * ```ts
 * import { SqliteClient } from "@effect/sql-sqlite-node"
 * import { Effect, Layer } from "effect"
 * import { Actor, Commands } from "causalog"
 * import { Sqlite } from "@causalog/sqlite"
 * import { library, MemberRegistered } from "./library.js"
 *
 * // The events live in `library.db`, beside the device's other data.
 * const Store = Sqlite.layer(library, { tableName: "library_events" }).pipe(
 *   Layer.provide(SqliteClient.layer({ filename: "library.db" }))
 * )
 *
 * export const program = Commands.run(MemberRegistered, { name: "Mary" }).pipe(
 *   Actor.provide(Actor.test()),
 *   Effect.provide(Store)
 * )
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const layer = (
	registry: Registry.Any,
	options?: SqliteStoreOptions
): Layer.Layer<Store.Device, LayerError, SqlClient.SqlClient> =>
	storeLayer<Store.Device, LayerError, SqlClient.SqlClient>(make(registry, options), allSyncPorts)

/**
 * The SQLite store of a Cloudflare Durable Object: {@link layer} with `maxBoundParameters: 100`, the most
 * parameters a Durable Object's SQLite binds in one statement, so inserts and id lookups are chunked to fit. The
 * other options apply as they do to {@link layer}. Needs a `SqlClient` over the Durable Object's storage.
 *
 * **Example** (The store of a Durable Object)
 *
 * ```ts
 * import { Layer } from "effect"
 * import type * as SqlClient from "effect/sql/SqlClient"
 * import { Sqlite } from "@causalog/sqlite"
 * import { library } from "./library.js"
 *
 * // `Storage` is the `SqlClient` over the Durable Object's `ctx.storage.sql`, from its SQLite driver.
 * export const storeOf = (Storage: Layer.Layer<SqlClient.SqlClient>) =>
 *   Sqlite.layerDurableObject(library, { tableName: "library_events" }).pipe(Layer.provide(Storage))
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const layerDurableObject = (
	registry: Registry.Any,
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
 *
 * **Example** (The store laws on SQLite)
 *
 * ```ts
 * import { Verify } from "@causalog/testing"
 * import { Sqlite } from "@causalog/sqlite"
 * import { Library } from "./library.js"
 *
 * // Each history runs on a new in-memory database: no file, nothing to provide.
 * export const report = Verify.stores(Library, [Sqlite.layerTest])
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const layerTest: ((registry: Registry.Any) => Layer.Layer<Store.Device, unknown>) & { readonly storeName: "SQLite" } =
	Object.assign(
		(registry: Registry.Any) =>
			Layer.unwrap(
				Effect.map(
					Effect.promise(() => import(/* @vite-ignore */ nodeDriver) as Promise<typeof import("@effect/sql-sqlite-node")>),
					({ SqliteClient }) => layer(registry).pipe(Layer.provide(SqliteClient.layer({ filename: ":memory:" })))
				)
			),
		{ storeName: "SQLite" as const }
	)
