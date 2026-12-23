/**
 * The Postgres store's ledger of devices (`DeviceLedger`): the
 * `<table>_devices` side table, one row per `origin`, created by layout 5, with the registry columns of layout 6.
 */
import { storageFailureOf } from "causalog/store/authoring"
import { type StorageFailure } from "causalog"
import { Position } from "causalog/store"
import { LEDGER_ORIGIN_POSITION } from "causalog/internal"
import type { DeviceLedger, DeviceRecord, DeviceRegistry } from "causalog/sync-ports"
import { Clock, Effect, Option } from "effect"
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

/** The columns layout 6 adds to the ledger's table: the recorded revisions, when they were seen, the presented registry. */
export const devicesRegistryColumns = ["revisions TEXT", "seen_at BIGINT", "presented TEXT"] as const

interface DeviceRow {
	readonly origin: string
	readonly sequence: string | number
	readonly position: string
	readonly fingerprint: string | null
	readonly revisions: string | null
	readonly seen_at: string | number | null
	readonly presented: string | null
	readonly acknowledged_at: string | number
}

const fromRow = (row: DeviceRow): DeviceRecord => ({
	origin: row.origin,
	sequence: Number(row.sequence),
	position: Position.make(row.position),
	...(row.fingerprint === null ? {} : { fingerprint: row.fingerprint }),
	...(row.revisions === null ? {} : { revisions: JSON.parse(row.revisions) as Record<string, number> }),
	...(row.seen_at === null ? {} : { seenAt: Number(row.seen_at) }),
	...(row.presented === null ? {} : { presented: JSON.parse(row.presented) as DeviceRegistry }),
	acknowledgedAt: Number(row.acknowledged_at),
})

export const makeDeviceLedger = (sql: SqlClient.SqlClient, table: string): DeviceLedger["Service"] => {
	const devices = devicesTableOf(table)
	const storageError = (what: string) => (e: unknown) =>
		storageFailureOf(e, `${what}: ${describeSqlError(e)}`)
	return {
		device: (origin) =>
			sql<DeviceRow>`
				SELECT origin, sequence, position, fingerprint, revisions, seen_at, presented, acknowledged_at
				FROM ${sql(devices)} WHERE origin = ${origin}
			`.withoutTransform.pipe(
				Effect.map((rows) => Option.map(Option.fromUndefinedOr(rows[0]), fromRow)),
				Effect.mapError(storageError(`reading device ${origin} from the ledger`))
			),
		// Never backwards: the update only applies to a lower recorded sequence.
		// Times are the hub's `Clock` (its recorded time), never the host's `Date`.
		acknowledge: (origin, { sequence, position }) =>
			Effect.flatMap(Clock.currentTimeMillis, (now) =>
				sql`
					INSERT INTO ${sql(devices)} (origin, sequence, position, acknowledged_at)
					VALUES (${origin}, ${sequence}, ${position}, ${now})
					ON CONFLICT (origin) DO UPDATE
					SET sequence = EXCLUDED.sequence, position = EXCLUDED.position, acknowledged_at = EXCLUDED.acknowledged_at
					WHERE ${sql(devices)}.sequence < EXCLUDED.sequence
				`.withoutTransform.pipe(Effect.asVoid, Effect.mapError(storageError(`acknowledging device ${origin}`)))),
		present: (origin, registry) =>
			Effect.flatMap(Clock.currentTimeMillis, (now) =>
				sql`
					INSERT INTO ${sql(devices)} (origin, sequence, position, presented, acknowledged_at)
					VALUES (${origin}, 0, ${LEDGER_ORIGIN_POSITION}, ${JSON.stringify(registry)}, ${now})
					ON CONFLICT (origin) DO UPDATE SET presented = EXCLUDED.presented
				`.withoutTransform.pipe(Effect.asVoid, Effect.mapError(storageError(`keeping device ${origin}'s presented registry`)))),
		record: (origin, registry, seenAt) =>
			Effect.flatMap(Clock.currentTimeMillis, (now) =>
				sql`
					INSERT INTO ${sql(devices)} (origin, sequence, position, fingerprint, revisions, seen_at, acknowledged_at)
					VALUES (${origin}, 0, ${LEDGER_ORIGIN_POSITION}, ${registry.fingerprint}, ${JSON.stringify(registry.revisions)}, ${seenAt}, ${now})
					ON CONFLICT (origin) DO UPDATE
					SET fingerprint = EXCLUDED.fingerprint, revisions = EXCLUDED.revisions, seen_at = EXCLUDED.seen_at
				`.withoutTransform.pipe(Effect.asVoid, Effect.mapError(storageError(`recording device ${origin}'s registry`)))),
		seenSince: (since) =>
			sql<DeviceRow>`
				SELECT origin, sequence, position, fingerprint, revisions, seen_at, presented, acknowledged_at
				FROM ${sql(devices)} WHERE seen_at >= ${since}
			`.withoutTransform.pipe(
				Effect.map((rows) => rows.map(fromRow)),
				Effect.mapError(storageError("listing the devices seen recently"))
			),
	}
}
