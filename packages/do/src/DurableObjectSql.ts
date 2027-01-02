/**
 * A `SqlClient` over a Durable Object's SQL storage, built on `@effect/sql-sqlite-do`. The SQLite store runs on it
 * unchanged: `Sqlite.layerDurableObject(registry)` over `DurableObjectSql.layer({ storage: ctx.storage })`.
 *
 * @since 0.1.0
 * @experimental
 */
import { SqliteClient } from "@effect/sql-sqlite-do"
import { Context, Effect, Layer } from "effect"
import * as Reactivity from "effect/reactivity/Reactivity"
import { SqlClient, SqlError } from "effect/sql"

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
 * A transaction inside another is not supported yet: `sql.withTransaction` called while one of this client's
 * transactions is open fails at once with a `SqlError` saying so, without running its effect. The SQLite store's
 * append runs a transaction of its own, so two appends inside one `sql.withTransaction` fail this way. Nesting comes
 * with the store's synchronous commit.
 *
 * **Example** (The SQLite store of a Durable Object)
 *
 * ```ts
 * import { Layer, Schema as S } from "effect"
 * import { DurableObjectSql, type DurableObjectStorage } from "@causalog/do"
 * import { Sqlite } from "@causalog/sqlite"
 * import { Registry } from "causalog"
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
	Layer.effect(
		SqlClient.SqlClient,
		Effect.map(
			// The adopted client types its options with `@cloudflare/workers-types`; the port has the platform's shape,
			// so the object's storage (or the shim) is what it takes.
			SqliteClient.make({ storage: options.storage as never }),
			(client) => {
				const withTransaction = client.withTransaction
				// The adopted client's nested transaction never resumes over the shim (the inner storage transaction
				// waits on the outer one): refuse it instead, before it opens.
				return Object.assign(client, {
					withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
						Effect.withFiber((fiber) => {
							const open = Context.get(fiber.context, OpenTransaction)
							return open.has(client)
								? Effect.fail(nested)
								: withTransaction(
										Effect.provideService(effect, OpenTransaction, new Set([...open, client]))
									)
						}),
				}) as SqlClient.SqlClient
			}
		)
	).pipe(Layer.provide(Reactivity.layer))

/** The clients whose transaction the current fibre runs in. */
const OpenTransaction = Context.Reference<ReadonlySet<object>>("causalog/DurableObjectSqlOpenTransaction", {
	defaultValue: () => new Set(),
})

/** The failure of a transaction inside another. */
const nested = new SqlError.SqlError({
	reason: new SqlError.UnknownError({
		cause: new Error("nested transaction"),
		message:
			"A transaction inside another is not supported on a Durable Object yet: it comes with the SQLite store's " +
			"synchronous commit (causalog#215). Run the inner effect without its own sql.withTransaction.",
		operation: "transaction",
	}),
})
