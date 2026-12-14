/**
 * The skewed-clock law (TM02) on a memory hub and memory devices; and against
 * a hub whose clock check is off, which it catches (a fast clock's note joins
 * the log claimed 10 minutes ahead of the hub's clock).
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect, Logger } from "effect"
import * as fc from "fast-check"

import { Memory } from "causalog/memory"
import { skewedClocks } from "./SyncLaws.js"

import type { SkewedSides, SkewedWrite } from "./SyncLaws.js"

const writes: fc.Arbitrary<ReadonlyArray<SkewedWrite>> = fc.array(
	fc.record({ device: fc.constantFrom("correct", "fast", "slow"), follows: fc.boolean() }),
	{ minLength: 1, maxLength: 8 }
)

const quiet = Effect.provide(Logger.layer([]))

const memory: SkewedSides = {
	hub: (registry) => Memory.layer(registry),
	device: () => ({ open: (registry) => Memory.layer(registry) }),
}

describe("SyncLaws.skewedClocks (TM02)", () => {
	it("holds on a memory hub and memory devices", async () => {
		const totals = { written: 0, heldForClockAhead: 0, continuedHeld: 0 }
		await fc.assert(
			fc.asyncProperty(writes, async (w) => {
				const covered = await Effect.runPromise(skewedClocks(memory, w).pipe(quiet))
				for (const key of Object.keys(totals) as Array<keyof typeof totals>) totals[key] += covered[key]
			}),
			{ numRuns: 40 }
		)
		// The generated writes reach what the law is about.
		expect(totals.heldForClockAhead).toBeGreaterThan(0)
		expect(totals.continuedHeld).toBeGreaterThan(0)
		expect(totals.written).toBeGreaterThan(totals.heldForClockAhead)
	}, 120_000)

	it("names the fast note when the hub's window is wider than its clock", async () => {
		// A fast device 10 minutes ahead, and a law of 5 minutes: the hub must hold it.
		const failure = await Effect.runPromise(
			skewedClocks(memory, [{ device: "fast", follows: false }], { clockAhead: false }).pipe(
				quiet,
				Effect.match({ onFailure: (e) => e.message, onSuccess: () => "held" })
			)
		)
		expect(failure).toMatch(/^after write 0, the hub.s log holds notes claimed more than .* ahead of its clock/)
	}, 60_000)
})
