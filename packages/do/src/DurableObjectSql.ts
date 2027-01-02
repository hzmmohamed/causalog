/**
 * A `SqlClient` over a Durable Object's SQL storage, built on `@effect/sql-sqlite-do`. The SQLite store runs on it
 * unchanged: `Sqlite.layerDurableObject(registry)` over `DurableObjectSql.layer({ storage: ctx.storage })`.
 *
 * @since 0.1.0
 * @experimental
 */
import { SqliteClient } from "@effect/sql-sqlite-do"
import { Layer } from "effect"
import type { SqlClient } from "effect/sql"

import type { DurableObjectStorage } from "./Storage.js"

/**
 * What {@link layer} takes: the object's storage, `ctx.storage` as the platform gives it (in a test, the shim of
 * `@causalog/do/testing`).
 *
 * @since 0.1.0
 * @experimental
 */
export interface Options {
	readonly storage: DurableObjectStorage
}

/**
 * A `SqlClient` over the object's SQL storage. It runs one statement at a time, and gives a blob back as a
 * `Uint8Array`.
 *
 * `sql.withTransaction` sends no transaction SQL, which the object refuses: it runs its effect inside
 * `storage.transaction()`, so what the effect wrote is kept when it succeeds and discarded, all of it, when it
 * fails, the failure coming out as it went in. A statement the object refuses (over 100 bound parameters, a value
 * over 8 MiB, transaction SQL) fails with a `SqlError`, and the client answers the next one.
 *
 * **Example** (The SQLite store of a Durable Object)
 *
 * ```ts
 * import { Layer } from "effect"
 * import { DurableObjectSql, type DurableObjectStorage } from "@causalog/do"
 * import { Sqlite } from "@causalog/sqlite"
 * import { Registry } from "causalog"
 * import { Schema as S } from "effect"
 *
 * const parcels = Registry.define({
 *   Shipping: { ParcelRegistered: { payload: { ref: S.String }, oneFactPer: ["ref"] } },
 * })
 *
 * // `storage` is the object's `ctx.storage`.
 * export const storeOf = (storage: DurableObjectStorage) =>
 *   Sqlite.layerDurableObject(parcels).pipe(Layer.provide(DurableObjectSql.layer({ storage })))
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const layer = (options: Options): Layer.Layer<SqlClient.SqlClient> =>
	// The adopted client types its options with `@cloudflare/workers-types`; the port has the platform's shape, so the
	// object's storage (or the shim) is what it takes.
	SqliteClient.layer({ storage: options.storage as never }) as Layer.Layer<SqlClient.SqlClient>
