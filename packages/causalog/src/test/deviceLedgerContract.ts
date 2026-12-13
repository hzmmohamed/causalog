/**
 * The hub's ledger of devices (`DeviceLedger`, SEC04), as every store a hub
 * runs on keeps it: per origin, the last acknowledged position, never moved
 * backwards, with the recorded fingerprint kept beside it; and, for a store
 * that outlives its process, still there when the store is opened again.
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect, Option } from "effect"

import { sequencePosition } from "../Position.js"
import { DeviceLedger } from "../SyncPorts.js"

import type { Layer } from "effect"

export interface DeviceLedgerContractOptions {
	/** A store layer over a fresh backing; called once per test. */
	readonly fresh: () => Layer.Layer<DeviceLedger, unknown>
	/**
	 * Two layers over one durable backing, for a store that outlives its
	 * process: what the first records, the second reads.
	 */
	readonly reopened?: () => readonly [Layer.Layer<DeviceLedger, unknown>, Layer.Layer<DeviceLedger, unknown>]
}

export const deviceLedgerContract = (name: string, options: DeviceLedgerContractOptions): void => {
	describe(`${name}: the hub's ledger of devices (SEC04)`, () => {
		it.effect("records per origin and never moves a position backwards", () =>
			Effect.gen(function* () {
				const ledger = yield* DeviceLedger
				expect(Option.isNone(yield* ledger.device("phone-a"))).toBe(true)

				yield* ledger.acknowledge("phone-a", { sequence: 5, position: sequencePosition(5) })
				yield* ledger.acknowledge("phone-b", { sequence: 2, position: sequencePosition(2) })
				yield* ledger.acknowledge("phone-a", { sequence: 3, position: sequencePosition(3) })

				const a = Option.getOrThrow(yield* ledger.device("phone-a"))
				expect(a).toMatchObject({ origin: "phone-a", sequence: 5, position: sequencePosition(5) })
				expect(Option.getOrThrow(yield* ledger.device("phone-b")).sequence).toBe(2)

				yield* ledger.acknowledge("phone-a", { sequence: 9, position: sequencePosition(9) })
				expect(Option.getOrThrow(yield* ledger.device("phone-a")).sequence).toBe(9)
			}).pipe(Effect.provide(options.fresh()))
		)

		it.effect("keeps the recorded fingerprint beside the position", () =>
			Effect.gen(function* () {
				const ledger = yield* DeviceLedger
				yield* ledger.recordFingerprint("phone-c", "fp-1")
				expect(Option.getOrThrow(yield* ledger.device("phone-c"))).toMatchObject({
					sequence: 0,
					fingerprint: "fp-1",
				})
				yield* ledger.acknowledge("phone-c", { sequence: 4, position: sequencePosition(4) })
				expect(Option.getOrThrow(yield* ledger.device("phone-c"))).toMatchObject({
					sequence: 4,
					fingerprint: "fp-1",
				})
			}).pipe(Effect.provide(options.fresh()))
		)

		const reopened = options.reopened
		if (reopened !== undefined) {
			it.effect("is still there when the store is opened again", () =>
				Effect.gen(function* () {
					const [first, second] = reopened()
					yield* Effect.flatMap(DeviceLedger, (ledger) =>
						ledger.acknowledge("phone-d", { sequence: 7, position: sequencePosition(7) })
					).pipe(Effect.provide(first))
					const record = yield* Effect.flatMap(DeviceLedger, (ledger) => ledger.device("phone-d")).pipe(
						Effect.provide(second)
					)
					expect(Option.getOrThrow(record).sequence).toBe(7)
				})
			)
		}
	})
}
