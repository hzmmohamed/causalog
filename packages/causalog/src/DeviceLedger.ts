/**
 * The hub's ledger of devices (`DeviceLedger`, SEC04, EV02) over a store's own
 * records: one JSON record per `origin`, read, written and listed through the
 * functions a store gives. The memory store keeps them in a map, the
 * key-value store under its own keys; the SQL stores keep a table instead.
 *
 * @internal
 * @module
 */
import { Clock, Effect, Option } from "effect"

import { Position, sequencePosition } from "./Position.js"

import type { PersistedStorageError } from "./StoreErrors.js"
import type { DeviceLedger, DeviceRecord, DeviceRegistry } from "./SyncPorts.js"

/** Where a {@link deviceLedgerOver} ledger keeps its records: one string per origin. */
export interface DeviceRecords {
	readonly read: (origin: string) => Effect.Effect<string | undefined, PersistedStorageError>
	readonly write: (origin: string, record: string) => Effect.Effect<void, PersistedStorageError>
	/** Every record, with its origin. */
	readonly list: () => Effect.Effect<ReadonlyArray<readonly [origin: string, record: string]>, PersistedStorageError>
}

interface StoredRecord {
	readonly sequence: number
	readonly position: string
	readonly fingerprint?: string
	readonly revisions?: Record<string, number>
	readonly seenAt?: number
	readonly presented?: DeviceRegistry
	readonly acknowledgedAt: number
}

const decode = (origin: string, raw: string): DeviceRecord => {
	const record = JSON.parse(raw) as StoredRecord
	return {
		origin,
		sequence: record.sequence,
		position: Position.make(record.position),
		...(record.fingerprint === undefined ? {} : { fingerprint: record.fingerprint }),
		...(record.revisions === undefined ? {} : { revisions: record.revisions }),
		...(record.seenAt === undefined ? {} : { seenAt: record.seenAt }),
		...(record.presented === undefined ? {} : { presented: record.presented }),
		acknowledgedAt: record.acknowledgedAt,
	}
}

const encode = (record: DeviceRecord): string =>
	JSON.stringify({
		sequence: record.sequence,
		position: record.position,
		...(record.fingerprint === undefined ? {} : { fingerprint: record.fingerprint }),
		...(record.revisions === undefined ? {} : { revisions: { ...record.revisions } }),
		...(record.seenAt === undefined ? {} : { seenAt: record.seenAt }),
		...(record.presented === undefined
			? {}
			: { presented: { fingerprint: record.presented.fingerprint, revisions: { ...record.presented.revisions } } }),
		acknowledgedAt: record.acknowledgedAt,
	} satisfies StoredRecord)

/** The position a device with no acknowledged position is recorded at: the store's sequence 0. */
export const LEDGER_ORIGIN_POSITION = sequencePosition(0)

/** A {@link DeviceLedger} over a store's records (see the module's comment). */
export const deviceLedgerOver = (records: DeviceRecords): DeviceLedger["Service"] => {
	const device = (origin: string) =>
		records.read(origin).pipe(Effect.map((raw) => Option.map(Option.fromUndefinedOr(raw), (r) => decode(origin, r))))
	/** Rewrites the device's record, or writes a new one at position 0. */
	const update = (origin: string, change: (record: DeviceRecord, now: number) => DeviceRecord) =>
		Effect.gen(function* () {
			const held = yield* device(origin)
			// The hub's recorded time: its `Clock`, never the host's `Date` (threat-model §5).
			const now = yield* Clock.currentTimeMillis
			const record = Option.getOrElse(held, () => ({
				origin,
				sequence: 0,
				position: LEDGER_ORIGIN_POSITION,
				acknowledgedAt: now,
			}))
			yield* records.write(origin, encode(change(record, now)))
		})
	return {
		device,
		acknowledge: (origin, { sequence, position }) =>
			Effect.gen(function* () {
				const held = yield* device(origin)
				if (Option.isSome(held) && held.value.sequence >= sequence) return
				yield* update(origin, (record, now) => ({ ...record, sequence, position, acknowledgedAt: now }))
			}),
		present: (origin, registry) =>
			update(origin, (record) => ({
				...record,
				presented: { fingerprint: registry.fingerprint, revisions: registry.revisions },
			})),
		record: (origin, registry, seenAt) =>
			update(origin, (record) => ({
				...record,
				fingerprint: registry.fingerprint,
				revisions: registry.revisions,
				seenAt,
			})),
		seenSince: (since) =>
			records
				.list()
				.pipe(
					Effect.map((all) =>
						all
							.map(([origin, raw]) => decode(origin, raw))
							.filter((record) => record.seenAt !== undefined && record.seenAt >= since)
					)
				),
	}
}
