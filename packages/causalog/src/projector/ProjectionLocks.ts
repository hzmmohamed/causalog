/**
 * The projector's advisory locks, in one place: the key of a projector in a
 * schema, and the one expression that turns a key into a lock id,
 * `hashtextextended(key, 0)`. The runner's session lease, a step's
 * transaction lock, a replay's lock and the lease view all take the same id
 * from here, so they exclude one another. Production projectors hold these
 * locks across deploys: the key text and the expression must not change by a
 * byte.
 *
 * Not exported by any published entry point (DR-15): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 * @module
 */
import * as SqlClient from "effect/sql/SqlClient"
import { Effect } from "effect"
import type * as SqlError from "effect/sql/SqlError"

/** The advisory-lock key of one projector in one schema (the checkpoint row's identity). */
export const leaseKey = (schema: string, projectorId: string): string =>
	`projector:${schema}.${projectorId}`

/** The lock id of the key a SQL expression holds (`$1`, a column): `hashtextextended(<key>, 0)`. */
export const lockIdOf = (keyExpression: string): string => `hashtextextended(${keyExpression}, 0)`

/** Takes the session lock of the key bound to `$1`, without waiting; one row, `acquired`. */
export const TRY_SESSION_LOCK = `SELECT pg_try_advisory_lock(${lockIdOf("$1")}) AS acquired`

/** Releases the session lock of the key bound to `$1`. */
export const SESSION_UNLOCK = `SELECT pg_advisory_unlock(${lockIdOf("$1")})`

/**
 * The lock id of `key`, as a fragment of a statement: {@link lockIdOf} with
 * the key bound as a parameter.
 */
export const lockId = (sql: SqlClient.SqlClient, key: string) => sql`hashtextextended(${key}, 0)`

/** Takes the transaction lock of `key` without waiting; whether it was granted. Held to the commit. */
export const tryTransactionLock = (
	key: string
): Effect.Effect<boolean, SqlError.SqlError, SqlClient.SqlClient> =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		sql<{
			locked: boolean
		}>`SELECT pg_try_advisory_xact_lock(${lockId(sql, key)}) AS locked`.withoutTransform.pipe(
			Effect.map((rows) => rows[0]?.locked === true)
		)
	)

/** Waits for the transaction lock of `key`. Held to the commit. */
export const transactionLock = (
	key: string
): Effect.Effect<void, SqlError.SqlError, SqlClient.SqlClient> =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		Effect.asVoid(sql`SELECT pg_advisory_xact_lock(${lockId(sql, key)})`)
	)
