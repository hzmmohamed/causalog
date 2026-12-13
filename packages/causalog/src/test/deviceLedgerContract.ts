/**
 * The hub's ledger of devices (`DeviceLedger`, SEC04), as every store a hub
 * runs on keeps it: per origin, the last acknowledged position, never moved
 * backwards, with the presented and the recorded registry kept beside it
 * (EV02) and listed by when they were seen; and, for a store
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

		it.effect("keeps the presented and the recorded registry beside the position", () =>
			Effect.gen(function* () {
				const ledger = yield* DeviceLedger
				const v1 = { fingerprint: "fp-1", revisions: { A: 0, B: 1 } }
				const v2 = { fingerprint: "fp-2", revisions: { A: 1, B: 1 } }
				yield* ledger.present("phone-c", v1)
				const presented = Option.getOrThrow(yield* ledger.device("phone-c"))
				expect(presented).toMatchObject({ sequence: 0, presented: v1 })
				expect(presented.fingerprint).toBeUndefined()

				yield* ledger.acknowledge("phone-c", { sequence: 4, position: sequencePosition(4) })
				yield* ledger.record("phone-c", v1, 1_000)
				yield* ledger.present("phone-c", v2)
				expect(Option.getOrThrow(yield* ledger.device("phone-c"))).toMatchObject({
					sequence: 4,
					fingerprint: "fp-1",
					revisions: { A: 0, B: 1 },
					seenAt: 1_000,
					presented: v2,
				})
				// Recording a registry for a device with no record creates one at position 0.
				yield* ledger.record("phone-e", v2, 3_000)
				expect(Option.getOrThrow(yield* ledger.device("phone-e"))).toMatchObject({ sequence: 0, fingerprint: "fp-2" })
			}).pipe(Effect.provide(options.fresh()))
		)

		it.effect("lists the devices whose recorded registry was seen since a time", () =>
			Effect.gen(function* () {
				const ledger = yield* DeviceLedger
				yield* ledger.record("old", { fingerprint: "fp-old", revisions: { A: 0 } }, 1_000)
				yield* ledger.record("new", { fingerprint: "fp-new", revisions: { A: 1 } }, 5_000)
				yield* ledger.present("never-recorded", { fingerprint: "fp-x", revisions: {} })
				yield* ledger.acknowledge("no-registry", { sequence: 2, position: sequencePosition(2) })
				const seen = yield* ledger.seenSince(2_000)
				expect(seen.map((r) => [r.origin, r.fingerprint, r.revisions, r.seenAt])).toEqual([
					["new", "fp-new", { A: 1 }, 5_000],
				])
				expect((yield* ledger.seenSince(0)).map((r) => r.origin).sort()).toEqual(["new", "old"])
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
