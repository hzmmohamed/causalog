import { describe, expect, it } from "@effect/vitest"
import { Duration, Effect, HashMap, Option, Schema as S } from "effect"
import * as Arr from "effect/Array"

import * as Drain from "../../projector/Drain.js"
import { Concern, concernsOf, UnitDrain } from "../../projector/Drain.js"
import type { UnitReading } from "../../projector/Drain.js"

/** A unit found at checkpoint 100, with an event of its tags pending and nothing measured late. */
const reading = (overrides: Partial<UnitReading> = {}): UnitReading => ({
	before: Option.some(100),
	after: Option.some(100),
	pending: true,
	latencyMs: Option.some(1_000),
	requirementMs: Option.some(10_000),
	...overrides,
})

const counts = { steps: 0, applied: 0, skipped: 0 }

describe("concernsOf", () => {
	it.effect("a unit at the head has none", () =>
		Effect.sync(() => {
			const atHead = reading({ pending: false, latencyMs: Option.some(0) })
			expect(concernsOf(UnitDrain.AtHead({ checkpoint: 100 }), atHead)).toEqual([])
			expect(
				concernsOf(UnitDrain.CaughtUp({ checkpoint: 120, ...counts, steps: 1 }), atHead)
			).toEqual([])
		})
	)

	it.effect("a failed step that did not move the row is stalled, with the failure", () =>
		Effect.sync(() => {
			const failed = UnitDrain.Failed({ message: "permission denied (42501)", ...counts })
			expect(concernsOf(failed, reading())).toEqual([
				Concern.Stalled({ reason: "step failed: permission denied (42501)" }),
			])
			// Moved before failing: not stalled.
			expect(concernsOf(failed, reading({ after: Option.some(150) }))).toEqual([])
			// Nothing of its tags waits: not stalled either.
			expect(concernsOf(failed, reading({ pending: false }))).toEqual([])
		})
	)

	it.effect("a unit with no row yet that stays at 0 is stuck", () =>
		Effect.sync(() => {
			const stuck = reading({ before: Option.none(), after: Option.some(0) })
			expect(
				Option.exists(
					Arr.head(concernsOf(UnitDrain.OutOfTime(counts), stuck)),
					Concern.$is("Stalled")
				)
			).toBe(true)
			// Unreadable after the run: not known to have moved.
			expect(
				concernsOf(UnitDrain.OutOfTime(counts), reading({ after: Option.none() })).length
			).toBe(1)
		})
	)

	it.effect("busy: skipped only when the holder did not move it either", () =>
		Effect.sync(() => {
			expect(concernsOf(UnitDrain.Busy(counts), reading({ after: Option.some(130) }))).toEqual([])
			expect(
				Option.exists(
					Arr.head(concernsOf(UnitDrain.Busy(counts), reading())),
					Concern.$is("Skipped")
				)
			).toBe(true)
		})
	)

	it.effect("paused and not set up are concerns with nothing pending; paused is never late", () =>
		Effect.sync(() => {
			const lateAndIdle = reading({ pending: false, latencyMs: Option.some(60_000) })
			expect(concernsOf(UnitDrain.Paused(), lateAndIdle)).toEqual([Concern.Paused()])
			expect(
				concernsOf(UnitDrain.SetupMismatch({ detail: "no setup recorded" }), reading())
			).toEqual([Concern.Skipped({ reason: "not set up for this code: no setup recorded" })])
		})
	)

	it.effect("late beside stalled, over the declared requirement only", () =>
		Effect.sync(() => {
			const failed = UnitDrain.Failed({ message: "boom", ...counts })
			expect(concernsOf(failed, reading({ latencyMs: Option.some(30_000) }))).toEqual([
				Concern.Stalled({ reason: "step failed: boom" }),
				Concern.Late({ latencyMs: 30_000, requirementMs: 10_000 }),
			])
			expect(
				concernsOf(
					failed,
					reading({ latencyMs: Option.some(30_000), requirementMs: Option.none() })
				)
			).toHaveLength(1)
		})
	)
})

describe("#198: the drain's report", () => {
	it.fails("#198: a drain report round-trips through Drain.Report as JSON", () => {
		const report: Drain.DrainReport = {
			head: 90,
			byUnit: HashMap.make(
				["at_head", UnitDrain.AtHead({ checkpoint: 90 })],
				["caught_up", UnitDrain.CaughtUp({ checkpoint: 90, steps: 2, applied: 3, skipped: 1 })],
				["busy", UnitDrain.Busy({ steps: 4, applied: 5, skipped: 6 })],
				["paused", UnitDrain.Paused()],
				["mismatch", UnitDrain.SetupMismatch({ detail: "changed" })],
				["failed", UnitDrain.Failed({ message: "boom", steps: 7, applied: 8, skipped: 9 })],
				["out_of_time", UnitDrain.OutOfTime({ steps: 10, applied: 11, skipped: 12 })]
			),
			before: HashMap.make(
				["at_head", Option.some(90)],
				["caught_up", Option.some(40)],
				["busy", Option.none()],
				["paused", Option.some(20)],
				["mismatch", Option.none()],
				["failed", Option.some(30)],
				["out_of_time", Option.some(50)]
			),
			elapsed: Duration.millis(1_234),
		}
		// @ts-expect-error #198: not built yet
		const encoded = S.encodeSync(Drain.Report)(report)
		const json = JSON.stringify(encoded)
		expect(typeof json).toBe("string")
		// @ts-expect-error #198: not built yet
		const decoded = S.decodeUnknownSync(Drain.Report)(JSON.parse(json))
		expect(decoded).toEqual(report)
	})
})
