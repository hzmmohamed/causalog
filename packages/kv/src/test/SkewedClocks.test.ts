/**
 * The skewed-clock law (TM02, `SyncLaws.skewedClocks`) with a key-value hub and key-value devices: a fast
 * clock's notes are held for `ClockAhead` and released once the hub's clock passes them, a slow clock's are
 * admitted, none is refused, and the fold by `(occurredAt, id)` is the order of writing.
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect, Logger } from "effect"
import * as fc from "fast-check"

import { SyncLaws } from "@causalog/testing/sync"
import { Kv, ListenableKeyValueStore } from "../index.js"

const sides: SyncLaws.SkewedSides = {
	hub: (registry) => Kv.layer(registry, { store: ListenableKeyValueStore.memory() }),
	device: () => ({ open: (registry) => Kv.layer(registry, { store: ListenableKeyValueStore.memory() }) }),
}

describe("SyncLaws.skewedClocks on key-value stores (TM02)", () => {
	it("a correct, a fast and a slow device: none refused, all admitted, the fold as with correct clocks", async () => {
		let held = 0
		await fc.assert(
			fc.asyncProperty(
				fc.array(fc.record({ device: fc.constantFrom("correct", "fast", "slow"), follows: fc.boolean() }), {
					minLength: 1,
					maxLength: 8,
				}),
				async (writes) => {
					const covered = await Effect.runPromise(
						SyncLaws.skewedClocks(sides, writes).pipe(Effect.provide(Logger.layer([])))
					)
					held += covered.heldForClockAhead
				}
			),
			{ numRuns: 25 }
		)
		expect(held).toBeGreaterThan(0)
	}, 120_000)
})
