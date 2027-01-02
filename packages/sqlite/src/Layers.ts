/**
 * The SQLite store, as `@causalog/sqlite` exports it (`Sqlite.*`): its layer (`layer`), the one for tests
 * (`layerTest`), and its layout without a database (`describe`). On a Cloudflare Durable Object the store is
 * `UnitStore.layer` of `@causalog/do`, built over this one.
 *
 * @since 0.1.0
 * @public
 */
import type * as SqlClient from "effect/sql/SqlClient"
import { Effect, Layer } from "effect"
import type { Store, StoreLayoutTooNew } from "causalog/store"
import type { Registry } from "causalog"
import { allSyncPorts, hashDdl, storeLayer } from "causalog/internal"
import type { StorageFailure } from "causalog"
import type { SqliteStoreOptions } from "./Options.js"
import { make, SQLITE_LAYOUT_VERSION } from "./Store.js"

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
 * What a SQLite store with these options puts in its database, as data, without a database: its table, the layout
 * this build brings it to, and a hash of both. A deployment manifest records it
 * (`Deployment.manifest(model, { store: Sqlite.describe(options) })`); a store whose database records a newer
 * layout refuses to open with `StoreLayoutTooNew`. The store keeps its sync state in the events table, so
 * `syncTable` is `false`.
 *
 * **Example** (The layout a deployment manifest records)
 *
 * ```ts
 * import { Deployment } from "causalog"
 * import { Sqlite } from "@causalog/sqlite"
 * import { Library } from "./library.js"
 *
 * // No database: the layout is this build's.
 * const layout = Sqlite.describe({ tableName: "library_events" })
 * console.log(layout.table, layout.layout, layout.ddlHash)
 *
 * export const manifest = Deployment.manifest(Library, { store: layout })
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const describe = (options?: Pick<SqliteStoreOptions, "tableName">): Layout => {
	const table = options?.tableName ?? "events"
	return {
		table,
		layout: SQLITE_LAYOUT_VERSION,
		syncTable: false,
		ddlHash: hashDdl(["sqlite", `table ${table}`, `layout ${SQLITE_LAYOUT_VERSION}`]),
	}
}

/**
 * What {@link describe} gives: the store's table, its layout, whether it keeps a sync side table, and a hash of
 * them (equal hashes, equal layout).
 *
 * @since 0.1.0
 * @public
 */
export interface Layout {
	readonly table: string
	/** The layout this build brings the table to: its last numbered migration step. */
	readonly layout: number
	/** Always `false`: the SQLite store keeps its sync state in the events table. */
	readonly syncTable: boolean
	/** sha256 of the store's kind, its table and its layout. */
	readonly ddlHash: string
}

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
