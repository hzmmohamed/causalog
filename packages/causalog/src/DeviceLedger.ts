/**
 * The hub's ledger of devices (`DeviceLedger`, SEC04) over a store's own
 * records: one JSON record per `origin`, read and written through the two
 * functions a store gives. The memory store keeps them in a map, the
 * key-value store under its own keys; the SQL stores keep a table instead.
 *
 * @internal
 * @module
 */
import { Effect, Option } from "effect"

import { Position, sequencePosition } from "./Position.js"

import type { PersistedStorageError } from "./StoreErrors.js"
import type { DeviceLedger, DeviceRecord } from "./SyncPorts.js"

/** Where a {@link deviceLedgerOver} ledger keeps its records: one string per origin. */
export interface DeviceRecords {
	readonly read: (origin: string) => Effect.Effect<string | undefined, PersistedStorageError>
	readonly write: (origin: string, record: string) => Effect.Effect<void, PersistedStorageError>
}

interface StoredRecord {
	readonly sequence: number
	readonly position: string
	readonly fingerprint?: string
	readonly acknowledgedAt: number
}

const decode = (origin: string, raw: string): DeviceRecord => {
	const record = JSON.parse(raw) as StoredRecord
	return {
		origin,
		sequence: record.sequence,
		position: Position.make(record.position),
		...(record.fingerprint === undefined ? {} : { fingerprint: record.fingerprint }),
		acknowledgedAt: record.acknowledgedAt,
	}
}

const encode = (record: DeviceRecord): string =>
	JSON.stringify({
		sequence: record.sequence,
		position: record.position,
		...(record.fingerprint === undefined ? {} : { fingerprint: record.fingerprint }),
		acknowledgedAt: record.acknowledgedAt,
	} satisfies StoredRecord)

/** The position a device with no acknowledged position is recorded at: the store's sequence 0. */
export const LEDGER_ORIGIN_POSITION = sequencePosition(0)

/** A {@link DeviceLedger} over a store's records (see the module's comment). */
export const deviceLedgerOver = (records: DeviceRecords): DeviceLedger["Service"] => {
	const device = (origin: string) =>
		records.read(origin).pipe(Effect.map((raw) => Option.map(Option.fromUndefinedOr(raw), (r) => decode(origin, r))))
	return {
		device,
		acknowledge: (origin, { sequence, position }) =>
			Effect.gen(function* () {
				const held = yield* device(origin)
				if (Option.isSome(held) && held.value.sequence >= sequence) return
				yield* records.write(
					origin,
					encode({
						origin,
						sequence,
						position,
						fingerprint: Option.isSome(held) ? held.value.fingerprint : undefined,
						acknowledgedAt: Date.now(),
					})
				)
			}),
		recordFingerprint: (origin, fingerprint) =>
			Effect.gen(function* () {
				const held = yield* device(origin)
				yield* records.write(
					origin,
					encode(
						Option.isSome(held)
							? { ...held.value, fingerprint }
							: { origin, sequence: 0, position: LEDGER_ORIGIN_POSITION, fingerprint, acknowledgedAt: Date.now() }
					)
				)
			}),
	}
}
