/**
 * The Postgres store's ledger of devices (`DeviceLedger`, SEC04): the
 * `<table>_devices` side table, one row per `origin`, created by layout 5.
 */
import { PersistedStorageError } from "causalog"
import { Position } from "causalog/store"
import { LEDGER_ORIGIN_POSITION } from "causalog/internal"
import type { DeviceLedger } from "causalog/internal"
import { Effect, Option } from "effect"
import type * as SqlClient from "effect/sql/SqlClient"
import { describeSqlError } from "./SqlErrors.js"

/** The ledger's table of a store whose events are in `table`. */
export const devicesTableOf = (table: string) => `${table}_devices`

/** The DDL of the ledger's table (layout 5). */
export const devicesTableDdl = (devicesTable: string, quote: (name: string) => string) => `
	CREATE TABLE IF NOT EXISTS ${quote(devicesTable)} (
		origin TEXT PRIMARY KEY,
		sequence BIGINT NOT NULL,
		position TEXT NOT NULL,
		fingerprint TEXT,
		acknowledged_at BIGINT NOT NULL
	)`

export const makeDeviceLedger = (sql: SqlClient.SqlClient, table: string): DeviceLedger["Service"] => {
	const devices = devicesTableOf(table)
	const storageError = (what: string) => (e: unknown) =>
		new PersistedStorageError({ message: `${what}: ${describeSqlError(e)}`, cause: e })
	return {
		device: (origin) =>
			sql<{ sequence: string | number; position: string; fingerprint: string | null; acknowledged_at: string | number }>`
				SELECT sequence, position, fingerprint, acknowledged_at FROM ${sql(devices)} WHERE origin = ${origin}
			`.withoutTransform.pipe(
				Effect.map((rows) =>
					Option.map(Option.fromUndefinedOr(rows[0]), (row) => ({
						origin,
						sequence: Number(row.sequence),
						position: Position.make(row.position),
						...(row.fingerprint === null ? {} : { fingerprint: row.fingerprint }),
						acknowledgedAt: Number(row.acknowledged_at),
					}))
				),
				Effect.mapError(storageError(`reading device ${origin} from the ledger`))
			),
		// Never backwards: the update only applies to a lower recorded sequence.
		acknowledge: (origin, { sequence, position }) =>
			sql`
				INSERT INTO ${sql(devices)} (origin, sequence, position, acknowledged_at)
				VALUES (${origin}, ${sequence}, ${position}, ${Date.now()})
				ON CONFLICT (origin) DO UPDATE
				SET sequence = EXCLUDED.sequence, position = EXCLUDED.position, acknowledged_at = EXCLUDED.acknowledged_at
				WHERE ${sql(devices)}.sequence < EXCLUDED.sequence
			`.withoutTransform.pipe(Effect.asVoid, Effect.mapError(storageError(`acknowledging device ${origin}`))),
		recordFingerprint: (origin, fingerprint) =>
			sql`
				INSERT INTO ${sql(devices)} (origin, sequence, position, fingerprint, acknowledged_at)
				VALUES (${origin}, 0, ${LEDGER_ORIGIN_POSITION}, ${fingerprint}, ${Date.now()})
				ON CONFLICT (origin) DO UPDATE SET fingerprint = EXCLUDED.fingerprint
			`.withoutTransform.pipe(
				Effect.asVoid,
				Effect.mapError(storageError(`recording device ${origin}'s fingerprint`))
			),
	}
}
