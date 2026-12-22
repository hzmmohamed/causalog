/**
 * #200 (T40-1, T40-2): `retryTransient` bounded by an option (`times`, the retries after the first attempt;
 * unbounded when left out), `isConflictError` following an `AggregateError`'s `errors`, and `TransientError.ts`
 * exporting what its callers use: the lock-timeout matcher and the two schedules become private, and the conflict
 * retry still reruns a lock timeout when asked to.
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect, Ref, Schedule } from "effect"

import * as TransientError from "../TransientError.js"

const deadlock = { code: "40P01" }
const uniqueViolation = { code: "23505" }

/**
 * Fails with `error` on every attempt, counting attempts. After 20 it fails with a non-transient error instead, so a
 * retry that is not bounded stops there rather than running for ever.
 */
const alwaysFailing = (attempts: Ref.Ref<number>, error: object) =>
	Effect.flatMap(Ref.updateAndGet(attempts, (n) => n + 1), (n) =>
		Effect.fail(n > 20 ? { code: "XX000", runaway: true } : error)
	)

/** Fails with a deadlock `failures` times, then succeeds with the attempt's number. */
const failingFor = (attempts: Ref.Ref<number>, failures: number) =>
	Effect.flatMap(Ref.updateAndGet(attempts, (n) => n + 1), (n) =>
		n <= failures ? Effect.fail(deadlock) : Effect.succeed(n)
	)

const schedule = Schedule.spaced("1 millis")

describe("#200: transient retries", () => {
	it.live.fails("#200: retryTransient gives up after the retries it is allowed", () =>
		Effect.gen(function* () {
			// @ts-expect-error #200: not built yet
			const twice = TransientError.retryTransient({ label: "twice", schedule, times: 2 })
			// @ts-expect-error #200: not built yet
			const never = TransientError.retryTransient({ label: "never", schedule, times: 0 })
			const unbounded = TransientError.retryTransient({ label: "unbounded", schedule })

			const attempts = yield* Ref.make(0)
			expect(yield* Effect.flip(twice(alwaysFailing(attempts, deadlock)))).toEqual(deadlock)
			expect(yield* Ref.get(attempts)).toBe(3)

			yield* Ref.set(attempts, 0)
			expect(yield* Effect.flip(never(alwaysFailing(attempts, deadlock)))).toEqual(deadlock)
			expect(yield* Ref.get(attempts)).toBe(1)

			yield* Ref.set(attempts, 0)
			expect(yield* unbounded(failingFor(attempts, 5))).toBe(6)

			for (const retry of [twice, unbounded]) {
				yield* Ref.set(attempts, 0)
				expect(yield* Effect.flip(retry(alwaysFailing(attempts, uniqueViolation)))).toEqual(uniqueViolation)
				expect(yield* Ref.get(attempts)).toBe(1)
			}
		})
	)

	it.fails("#200: a conflict inside an AggregateError is a conflict", () => {
		expect(TransientError.isConflictError(new AggregateError([{ code: "40P01" }]))).toBe(true)
		expect(TransientError.isConflictError(new AggregateError([new Error("x"), { cause: { code: "40001" } }]))).toBe(
			true
		)
		expect(
			TransientError.isConflictError({ cause: new AggregateError([{ reason: { _tag: "DeadlockError" } }]) })
		).toBe(true)
		expect(TransientError.isConflictError(new AggregateError([{ code: "23505" }]))).toBe(false)
		expect(TransientError.isConflictError(new AggregateError([]))).toBe(false)
	})

	it.fails("#200: TransientError exports what its callers use, and still retries lock timeouts on request", () => {
		const keys = Object.keys(TransientError)
		expect(keys).not.toContain("isLockTimeoutError")
		expect(keys).not.toContain("transientRetrySchedule")
		expect(keys).not.toContain("conflictRetrySchedule")
		expect(keys).toEqual(
			expect.arrayContaining([
				"isTransientError",
				"isTransientCause",
				"transientCode",
				"retryTransient",
				"isConflictError",
				"isRetriedConflict",
				"retryConflicts",
			])
		)
		expect(TransientError.isRetriedConflict({ lockTimeouts: true })({ code: "55P03" })).toBe(true)
		expect(TransientError.isRetriedConflict({})({ code: "55P03" })).toBe(false)
	})
})
