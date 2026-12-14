/**
 * The hub's quarantine (`QuarantineStore`, SEC02) over a store's own
 * records: one JSON record per held event id, read, written, removed and
 * listed through the four functions a store gives. The memory store keeps
 * them in a map, the key-value store under its own keys; the SQL stores keep
 * a table instead, with the event encoded by {@link encodeQuarantinedEvent}.
 *
 * @internal
 * @module
 */
import { DateTime, Effect, Option, Schema as S } from "effect"

import { FetchEventResponseSchema } from "./SyncPorts.js"

import type { PersistedStorageError } from "./StoreErrors.js"
import type { FetchEventResponse, QuarantinedEvent, QuarantineStore } from "./SyncPorts.js"

/** Where a {@link quarantineOver} quarantine keeps its records: one string per event id. */
export interface QuarantineRecords {
	readonly read: (eventId: string) => Effect.Effect<string | undefined, PersistedStorageError>
	readonly write: (eventId: string, record: string) => Effect.Effect<void, PersistedStorageError>
	readonly remove: (eventId: string) => Effect.Effect<void, PersistedStorageError>
	readonly all: () => Effect.Effect<ReadonlyArray<string>, PersistedStorageError>
}

const encodeEvent = S.encodeSync(FetchEventResponseSchema)
const decodeEvent = S.decodeUnknownSync(FetchEventResponseSchema)

/** The held event as JSON text: its wire form (`FetchEventResponse`), as pushed. */
export const encodeQuarantinedEvent = (event: FetchEventResponse): string => JSON.stringify(encodeEvent(event))

/** The held event back from {@link encodeQuarantinedEvent}'s text. */
export const decodeQuarantinedEvent = (text: string): FetchEventResponse => decodeEvent(JSON.parse(text))

interface StoredRecord {
	readonly event: string
	readonly reason: string
	readonly origin: string
	readonly receivedAt: number
}

const decode = (raw: string): QuarantinedEvent => {
	const record = JSON.parse(raw) as StoredRecord
	return {
		event: decodeQuarantinedEvent(record.event),
		reason: record.reason,
		origin: record.origin,
		receivedAt: DateTime.makeUnsafe(record.receivedAt),
	}
}

const encode = (entry: QuarantinedEvent): string =>
	JSON.stringify({
		event: encodeQuarantinedEvent(entry.event),
		reason: entry.reason,
		origin: entry.origin,
		receivedAt: DateTime.toEpochMillis(entry.receivedAt),
	} satisfies StoredRecord)

/** The quarantine's order: oldest received first, then by id. */
export const quarantineOrder = (a: QuarantinedEvent, b: QuarantinedEvent): number =>
	DateTime.toEpochMillis(a.receivedAt) - DateTime.toEpochMillis(b.receivedAt) ||
	(String(a.event.id) < String(b.event.id) ? -1 : String(a.event.id) > String(b.event.id) ? 1 : 0)

/** A {@link QuarantineStore} over a store's records (see the module's comment). */
export const quarantineOver = (records: QuarantineRecords): QuarantineStore["Service"] => {
	const get = (eventId: string) =>
		records.read(eventId).pipe(Effect.map((raw) => Option.map(Option.fromUndefinedOr(raw), decode)))
	return {
		hold: (entry) =>
			Effect.gen(function* () {
				const id = String(entry.event.id)
				if ((yield* records.read(id)) !== undefined) return
				yield* records.write(id, encode(entry))
			}),
		get,
		list: () => records.all().pipe(Effect.map((raws) => raws.map(decode).sort(quarantineOrder))),
		release: (eventId) => records.remove(eventId),
	}
}
