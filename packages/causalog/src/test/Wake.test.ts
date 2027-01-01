/**
 * The `Wake` port (L03, #207): the append notification a host without a
 * listener sends to its drains. `Wake.fromSinks` sends a NEAR signal at once,
 * then once more at the end of its debounce window when more signals came
 * inside it, with the latest position; a signal with an INTERACTIVE tag goes
 * to `now` at once, never to `near` (L03-6). A failing sink never fails a
 * notify.
 *
 * The port is read where its users read it, `causalog/store` (L03-4).
 */
import { describe, expect, it } from "@effect/vitest"
import { Clock, Duration, Effect, Exit, Schema as S, Sink } from "effect"
import { TestClock } from "effect/testing"
import * as fc from "fast-check"

import * as Store from "../store.js"

/** One message a sink received, with the clock's time when it ran. */
interface Sent {
	readonly at: number
	readonly message: string
}

/** A sink that records each message with the clock's time. */
const recorder = () => {
	const sent: Array<Sent> = []
	const sink = Sink.forEach((message: string) =>
		Effect.map(Clock.currentTimeMillis, (at) => {
			sent.push({ at, message })
		})
	)
	return { sent, sink }
}

/** The signal of an append whose last sequence number is `seq`. */
const signal = (seq: number, tags: ReadonlyArray<string>) => ({
	position: Store.sequencePosition(seq),
	tags,
})

/** What the tests use of a wake: the port's `notify`, which never fails. */
interface Notifies {
	readonly notify: (signal: { readonly position: Store.Position; readonly tags: ReadonlyArray<string> }) => Effect.Effect<void>
}

/** Reads a message back: the JSON of a signal. */
type Decode = (message: string) => { readonly position: string }

/** Lets forked work (a send the wake runs on its own fiber) run before the clock moves. */
const settle = Effect.forEach(Array.from({ length: 20 }), () => Effect.yieldNow, { discard: true })

/** Moves the TestClock to `ms` after `start`, running what falls due on the way. */
const to = (start: number, ms: number) =>
	Effect.flatMap(Clock.currentTimeMillis, (now) =>
		Effect.andThen(TestClock.adjust(Duration.millis(Math.max(0, start + ms - now))), settle)
	)

describe("Wake (L03)", () => {
	it.effect("#207: a NEAR wake is sent at once, then once more at the end of its window", () =>
		Effect.gen(function* () {
			const decode: Decode = S.decodeUnknownSync(S.fromJsonString(Store.Wake.Signal))
			const cases: ReadonlyArray<{
				readonly debounce: Duration.Input
				readonly expected: ReadonlyArray<readonly [number, number]>
			}> = [
				// The leading send, the trailing send at the window's end with the third signal, the fourth alone.
				{ debounce: "2 seconds", expected: [[0, 1], [2_000, 3], [5_000, 4]] },
				// A window a quarter as long: the second signal at its end, the third and fourth alone.
				{ debounce: "500 millis", expected: [[0, 1], [500, 2], [1_500, 3], [5_000, 4]] },
			]
			for (const c of cases) {
				const near = recorder()
				const now = recorder()
				const start = yield* Clock.currentTimeMillis
				const wake: Notifies = Store.Wake.fromSinks({
					near: near.sink,
					now: now.sink,
					debounce: c.debounce,
					interactiveTags: ["Scan"],
				})
				for (const [i, ms] of [0, 500, 1_500, 5_000].entries()) {
					yield* to(start, ms)
					yield* wake.notify(signal(i + 1, ["Note"]))
					yield* settle
				}
				yield* to(start, 20_000)
				expect(near.sent.map((s) => [s.at - start, decode(s.message).position])).toEqual(
					c.expected.map(([ms, seq]) => [ms, Store.sequencePosition(seq)])
				)
				expect(now.sent).toEqual([])
			}
		})
	)

	it.effect("#207: an interactive tag wakes at once, inside a window too", () =>
		Effect.gen(function* () {
			const decode: Decode = S.decodeUnknownSync(S.fromJsonString(Store.Wake.Signal))
			const near = recorder()
			const now = recorder()
			const start = yield* Clock.currentTimeMillis
			const wake: Notifies = Store.Wake.fromSinks({
				near: near.sink,
				now: now.sink,
				debounce: "2 seconds",
				interactiveTags: ["Scan"],
			})
			const signals: ReadonlyArray<readonly [number, ReadonlyArray<string>]> = [
				[0, ["Scan"]],
				[50, ["Note"]], // opens the NEAR window: [50 ms, 2.05 s)
				[100, ["Scan"]],
				[200, ["Scan"]],
				[1_000, ["Note"]], // inside the window: the trailing send carries it
				[1_500, ["Note", "Scan"]], // after it: a wake that counted it toward the window would send it at 2.05 s
			]
			for (const [i, [ms, tags]] of signals.entries()) {
				yield* to(start, ms)
				yield* wake.notify(signal(i + 1, tags))
				yield* settle
			}
			yield* to(start, 20_000)
			const timeline = (sent: ReadonlyArray<Sent>) =>
				sent.map((s) => [s.at - start, decode(s.message).position])
			// Each interactive signal at once (the three Scans and the Note + Scan), and only there.
			expect(timeline(now.sent)).toEqual([
				[0, Store.sequencePosition(1)],
				[100, Store.sequencePosition(3)],
				[200, Store.sequencePosition(4)],
				[1_500, Store.sequencePosition(6)],
			])
			// The window's leading send, and exactly one trailing send with the 1 s signal's position.
			expect(timeline(near.sent)).toEqual([
				[50, Store.sequencePosition(2)],
				[2_050, Store.sequencePosition(5)],
			])
		})
	)

	it.effect.fails("#209: the signal sent at a window's end names every tag appended inside it", () =>
		Effect.gen(function* () {
			const decode = S.decodeUnknownSync(S.fromJsonString(Store.Wake.Signal))
			const cases: ReadonlyArray<{
				readonly debounce: Duration.Input
				readonly signals: ReadonlyArray<readonly [number, ReadonlyArray<string>]>
				/** Each message's position (as the signal's sequence number, when the case says it) and its tags, sorted. */
				readonly expected: ReadonlyArray<readonly [number | undefined, ReadonlyArray<string>]>
			}> = [
				// The leading send names A; the trailing send, with the fourth signal's position, every tag after it, once.
				{
					debounce: "2 seconds",
					signals: [[0, ["A"]], [500, ["B"]], [1_000, ["C"]], [1_500, ["B", "D"]]],
					expected: [[1, ["A"]], [4, ["B", "C", "D"]]],
				},
				// A shorter window: the trailing send names the second signal's tag as well as the third's.
				{
					debounce: "500 millis",
					signals: [[0, ["X"]], [100, ["Y"]], [200, ["Z"]]],
					expected: [[undefined, ["X"]], [undefined, ["Y", "Z"]]],
				},
			]
			for (const c of cases) {
				const near = recorder()
				const now = recorder()
				const start = yield* Clock.currentTimeMillis
				const wake: Notifies = Store.Wake.fromSinks({
					near: near.sink,
					now: now.sink,
					debounce: c.debounce,
					interactiveTags: ["Scan"],
				})
				for (const [i, [ms, tags]] of c.signals.entries()) {
					yield* to(start, ms)
					yield* wake.notify(signal(i + 1, tags))
					yield* settle
				}
				yield* to(start, 20_000)
				const messages = near.sent.map((s) => decode(s.message))
				expect(messages, `${String(c.debounce)}: two messages`).toHaveLength(c.expected.length)
				for (const [i, [seq, tags]] of c.expected.entries()) {
					if (seq !== undefined) expect(messages[i]?.position).toEqual(Store.sequencePosition(seq))
					expect([...(messages[i]?.tags ?? [])].sort(), `${String(c.debounce)}: message ${i + 1}'s tags`).toEqual(tags)
				}
				expect(now.sent).toEqual([])
			}
		})
	)

	it(
		"#207: a failing sink never fails a notify",
		async () => {
			type Act = "ok" | "fail" | "die"
			const arbitrary = fc.record({
				debounce: fc.constantFrom(100, 500, 2_000),
				signals: fc.array(
					fc.record({
						gap: fc.integer({ min: 0, max: 3_000 }),
						tags: fc.subarray(["Note", "Scan", "Other"], { minLength: 1 }),
					}),
					{ minLength: 1, maxLength: 20 }
				),
				near: fc.array(fc.constantFrom<Act>("ok", "fail", "die"), { minLength: 1, maxLength: 8 }),
				now: fc.array(fc.constantFrom<Act>("ok", "fail", "die"), { minLength: 1, maxLength: 8 }),
			})
			// Sends that failed and were followed by another send to the same sink, over all runs.
			let recovered = 0

			/** A sink that records each send it is given, then acts by the pattern (cycled). */
			const acting = (pattern: ReadonlyArray<Act>) => {
				const sent: Array<Sent & { readonly act: Act }> = []
				const sink = Sink.forEach((message: string) =>
					Effect.flatMap(Clock.currentTimeMillis, (at) => {
						const act = pattern[sent.length % pattern.length] ?? "ok"
						sent.push({ at, message, act })
						return act === "fail"
							? Effect.fail(new Error("the sink fails"))
							: act === "die"
								? Effect.die(new Error("the sink dies"))
								: Effect.void
					})
				)
				return { sent, sink }
			}

			await fc.assert(
				fc.asyncProperty(arbitrary, async (c) => {
					/** Runs the signals through a wake on these sinks: every notify's exit, and what each sink was sent. */
					const runWith = (nearPattern: ReadonlyArray<Act>, nowPattern: ReadonlyArray<Act>) =>
						Effect.runPromise(
							Effect.scoped(
								Effect.gen(function* () {
									const near = acting(nearPattern)
									const now = acting(nowPattern)
									const start = yield* Clock.currentTimeMillis
									const wake: Notifies = Store.Wake.fromSinks({
										near: near.sink,
										now: now.sink,
										debounce: Duration.millis(c.debounce),
										interactiveTags: ["Scan"],
									})
									const exits: Array<Exit.Exit<void, unknown>> = []
									let ms = 0
									for (const [i, s] of c.signals.entries()) {
										ms += s.gap
										yield* to(start, ms)
										exits.push(yield* Effect.exit(wake.notify(signal(i + 1, s.tags))))
										yield* settle
									}
									yield* to(start, ms + 10 * c.debounce + 1_000)
									const timeline = (sent: ReadonlyArray<Sent>) =>
										sent.map((x) => [x.at - start, x.message] as const)
									return {
										exits,
										near: { timeline: timeline(near.sent), acts: near.sent.map((x) => x.act) },
										now: { timeline: timeline(now.sent), acts: now.sent.map((x) => x.act) },
									}
								})
							).pipe(Effect.provide(TestClock.layer()))
						)
					const control = await runWith(["ok"], ["ok"])
					const faulty = await runWith(c.near, c.now)
					// Every notify succeeds, whatever its sinks do.
					expect(faulty.exits.map(Exit.isSuccess)).toEqual(c.signals.map(() => true))
					// A sink that failed is still sent every message it is due: the same as sinks that never fail.
					expect(faulty.near.timeline).toEqual(control.near.timeline)
					expect(faulty.now.timeline).toEqual(control.now.timeline)
					for (const acts of [faulty.near.acts, faulty.now.acts])
						if (acts.slice(0, -1).some((a) => a !== "ok")) recovered++
				}),
				{ seed: 20_261_222, numRuns: 100 }
			)
			// The property met a failed send followed by another send to that sink.
			expect(recovered).toBeGreaterThan(0)
		},
		30_000
	)
})
