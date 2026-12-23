/**
 * The SQLite store's quarantine (`QuarantineStore`): the
 * `<table>_quarantine` side table, one row per held event, created by
 * layout 11. A held event is not in the events table, so no read of the log
 * can see it.
 */
import { storageFailureOf } from "causalog/store/authoring"
import { type StorageFailure } from "causalog"
import { decodeQuarantinedEvent, encodeQuarantinedEvent } from "causalog/internal"
import type { QuarantinedEvent, QuarantineStore } from "causalog/sync-ports"
import { DateTime, Effect, Option } from "effect"
import type * as SqlClient from "effect/sql/SqlClient"

/** The quarantine's table of a store whose events are in `table`. */
export const quarantineTableOf = (table: string) => `${table}_quarantine`

/** The DDL of the quarantine's table (layout 11). */
export const quarantineTableDdl = (quarantineTable: string, quote: (name: string) => string) => `
	CREATE TABLE IF NOT EXISTS ${quote(quarantineTable)} (
		event_id TEXT PRIMARY KEY,
		event TEXT NOT NULL,
		reason TEXT NOT NULL,
		origin TEXT NOT NULL,
		received_at INTEGER NOT NULL
	)`

interface Row {
	readonly event: string
	readonly reason: string
	readonly origin: string
	readonly received_at: string | number
}

const fromRow = (row: Row): QuarantinedEvent => ({
	event: decodeQuarantinedEvent(row.event),
	reason: row.reason,
	origin: row.origin,
	receivedAt: DateTime.makeUnsafe(Number(row.received_at)),
})

export const makeQuarantine = (sql: SqlClient.SqlClient, table: string): QuarantineStore["Service"] => {
	const quarantine = quarantineTableOf(table)
	const storageError = (what: string) => (e: unknown) =>
		storageFailureOf(e, `${what}: ${String(e)}`)
	return {
		// One already held keeps its first record.
		hold: (entry) =>
			sql`
				INSERT INTO ${sql(quarantine)} (event_id, event, reason, origin, received_at)
				VALUES (${String(entry.event.id)}, ${encodeQuarantinedEvent(entry.event)}, ${entry.reason}, ${entry.origin}, ${DateTime.toEpochMillis(entry.receivedAt)})
				ON CONFLICT (event_id) DO NOTHING
			`.pipe(Effect.asVoid, Effect.mapError(storageError(`quarantining ${String(entry.event.id)}`))),
		get: (eventId) =>
			sql<Row>`
				SELECT event, reason, origin, received_at FROM ${sql(quarantine)} WHERE event_id = ${eventId}
			`.pipe(
				Effect.map((rows) => Option.map(Option.fromUndefinedOr(rows[0]), fromRow)),
				Effect.mapError(storageError(`reading quarantined event ${eventId}`))
			),
		list: () =>
			sql<Row>`
				SELECT event, reason, origin, received_at FROM ${sql(quarantine)} ORDER BY received_at, event_id
			`.pipe(
				Effect.map((rows) => rows.map(fromRow)),
				Effect.mapError(storageError("listing the quarantine"))
			),
		release: (eventId) =>
			sql`DELETE FROM ${sql(quarantine)} WHERE event_id = ${eventId}`.pipe(
				Effect.asVoid,
				Effect.mapError(storageError(`releasing quarantined event ${eventId}`))
			),
	}
}
