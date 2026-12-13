/**
 * The device clock (TM01, `docs/architecture/threat-model.md` §5): a fixed
 * offset moves `DateTime.now`; an NTP-like query keeps the offset fresh from
 * the median of its samples, ignoring samples whose round trip is too long.
 */
import { describe, expect, it } from "@effect/vitest"
import { Clock, DateTime, Duration, Effect, Layer, Ref } from "effect"
import { TestClock } from "effect/testing"

import * as DeviceClock from "../DeviceClock.js"

describe("DeviceClock", () => {
	it.effect("a layer with offset +90 s moves DateTime.now by 90 s", () =>
		Effect.gen(function* () {
			const host = yield* DateTime.now
			const device = yield* DateTime.now.pipe(Effect.provide(DeviceClock.layer({ offset: "90 seconds" })))
			expect(DateTime.toEpochMillis(device) - DateTime.toEpochMillis(host)).toBe(90_000)
			const offset = yield* DeviceClock.offset.pipe(Effect.provide(DeviceClock.layer({ offset: "90 seconds" })))
			expect(Duration.toMillis(offset)).toBe(90_000)
		})
	)

	it.effect("an ntp layer adds the midpoint offset and ignores a sample with a large round trip", () =>
		Effect.gen(function* () {
			// The server runs 60 s ahead; the second answer took 5 s and claims +1 hour.
			const answers = yield* Ref.make<ReadonlyArray<"ahead" | "slow">>(["ahead", "slow"])
			const query = Effect.gen(function* () {
				const now = yield* Clock.currentTimeMillis
				const next = yield* Ref.modify(answers, (list) => [list[0], list.slice(1)] as const)
				if (next === "slow") return { serverTime: now + 3_600_000, roundTrip: "5 seconds" } as const
				// Answered 100 ms before receipt, after a 200 ms round trip.
				return { serverTime: now + 60_000 - 100, roundTrip: "200 millis" } as const
			}) satisfies Effect.Effect<DeviceClock.NtpSample>

			yield* Effect.gen(function* () {
				const device = yield* Layer.build(DeviceClock.ntp({ query, every: "1 minute", maxRoundTrip: "1 second" }))
				const offsetNow = Effect.map(Effect.provide(DeviceClock.offset, device), Duration.toMillis)
				expect(yield* offsetNow).toBe(60_000)
				// The next sample (one minute on) took 5 s: ignored, still the first estimate.
				yield* TestClock.adjust("1 minute")
				expect(yield* Ref.get(answers)).toEqual([])
				expect(yield* offsetNow).toBe(60_000)
				const now = yield* Effect.provide(DateTime.now, device)
				expect(DateTime.toEpochMillis(now)).toBe(60_000 + 60_000)
			}).pipe(Effect.scoped)
		})
	)

	it("the offset is the median of the accepted samples", () => {
		expect(DeviceClock.medianOffset([])).toBe(0)
		expect(DeviceClock.medianOffset([5, 1, 100])).toBe(5)
		expect(DeviceClock.medianOffset([1, 3, 5, 100])).toBe(4)
		expect(DeviceClock.sampleOffset({ serverTime: 1_000, roundTrip: "200 millis" }, 500)).toBe(600)
	})
})
