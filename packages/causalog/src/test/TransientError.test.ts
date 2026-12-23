import {
	AuthenticationError,
	ConnectionError,
	DeadlockError,
	LockTimeoutError,
	SqlError,
	UnknownError,
} from "effect/sql/SqlError"
import { describe, expect, it } from "@effect/vitest"
import { Cause, Effect, Exit, Fiber, Option, Ref, Schedule } from "effect"
import { TestClock } from "effect/testing"

import {
	isTransientCause,
	isTransientError,
	retryTransient,
	transientCode,
} from "../TransientError.js"

const pgError = (code: string, message = "boom") => Object.assign(new Error(message), { code })

describe("isTransientError", () => {
	it("recognises deadlock, serialization failure and lock timeout", () => {
		expect(isTransientError(pgError("40P01", "deadlock detected"))).toBe(true)
		expect(isTransientError(pgError("40001"))).toBe(true)
		expect(isTransientError(pgError("55P03", "canceling statement due to lock timeout"))).toBe(true)
	})

	it("recognises lost connections: class 08, shutdowns, socket errors, pg messages", () => {
		expect(isTransientError(pgError("08006"))).toBe(true)
		expect(isTransientError(pgError("57P01"))).toBe(true)
		expect(isTransientError(pgError("ECONNRESET"))).toBe(true)
		expect(isTransientError(new Error("Connection terminated unexpectedly"))).toBe(true)
		expect(isTransientError(new Error("timeout exceeded when trying to connect"))).toBe(true)
	})

	it("looks through SqlError and other wrappers' cause chains", () => {
		const wrapped = new SqlError({
			reason: new UnknownError({
				cause: pgError("40P01"),
				message: "Failed to execute statement",
			}),
		})
		expect(isTransientError(wrapped)).toBe(true)
		expect(isTransientError({ _tag: "PersistedStorageError", cause: wrapped })).toBe(true)
		expect(isTransientError(new AggregateError([new Error("x"), pgError("ECONNREFUSED")]))).toBe(
			true
		)
	})

	it("does not retry deterministic errors", () => {
		expect(isTransientError(pgError("23505", "duplicate key"))).toBe(false)
		expect(isTransientError(pgError("42P01", "relation does not exist"))).toBe(false)
		expect(
			isTransientError(new SqlError({ reason: new UnknownError({ cause: pgError("42703") }) }))
		).toBe(false)
		expect(isTransientError(new Error("handler bug"))).toBe(false)
		expect(isTransientError(undefined)).toBe(false)
		expect(isTransientError("40P01")).toBe(false)
	})

	it("stops at cyclic cause chains", () => {
		const a: { cause?: unknown } = {}
		const b = { cause: a }
		a.cause = b
		expect(isTransientError(a)).toBe(false)
	})
})

describe("isTransientCause", () => {
	it("is false for interruption and true for a transient defect", () => {
		expect(isTransientCause(Cause.interrupt())).toBe(false)
		expect(isTransientCause(Cause.die(pgError("40P01")))).toBe(true)
		expect(isTransientCause(Cause.fail(pgError("23505")))).toBe(false)
	})

	it("names the code", () => {
		expect(
			transientCode(
				Cause.fail(new SqlError({ reason: new UnknownError({ cause: pgError("40P01") }) }))
			)
		).toEqual(Option.some("40P01"))
		expect(transientCode(Cause.fail(new Error("Connection terminated")))).toEqual(Option.none())
	})

	it("names the socket code of a ConnectionError before its reason", () => {
		// @effect/sql-pg wraps a lost socket in a ConnectionError; the log line names the socket's code.
		const refused = (code: string) =>
			new SqlError({ reason: new ConnectionError({ cause: pgError(code, "connect failed"), message: "connect failed" }) })
		expect(transientCode(Cause.fail(refused("ECONNREFUSED")))).toEqual(Option.some("ECONNREFUSED"))
		expect(transientCode(Cause.fail(refused("57P01")))).toEqual(Option.some("57P01"))
	})
})

describe("retryTransient", () => {
	const fast = { label: "test", schedule: Schedule.recurs(10) }

	it.effect("retries transient failures until the work succeeds", () =>
		Effect.gen(function* () {
			const attempts = yield* Ref.make(0)
			const work = Ref.updateAndGet(attempts, (n) => n + 1).pipe(
				Effect.flatMap((n) =>
					n < 3
						? Effect.fail(
								new SqlError({
									reason: new UnknownError({ cause: pgError("40P01", "deadlock detected") }),
								})
							)
						: Effect.succeed("done")
				)
			)
			const result = yield* work.pipe(retryTransient(fast))
			expect(result).toBe("done")
			expect(yield* Ref.get(attempts)).toBe(3)
		})
	)

	it.effect("fails at once, unchanged, on a non-transient error", () =>
		Effect.gen(function* () {
			const attempts = yield* Ref.make(0)
			const error = new SqlError({
				reason: new UnknownError({ cause: pgError("23505", "duplicate key") }),
			})
			const exit = yield* Ref.update(attempts, (n) => n + 1).pipe(
				Effect.andThen(Effect.fail(error)),
				retryTransient(fast),
				Effect.exit
			)
			expect(Exit.isFailure(exit) && Cause.findErrorOption(exit.cause)).toEqual(Option.some(error))
			expect(yield* Ref.get(attempts)).toBe(1)
		})
	)

	it.effect("retries a transient defect too", () =>
		Effect.gen(function* () {
			const attempts = yield* Ref.make(0)
			const result = yield* Ref.updateAndGet(attempts, (n) => n + 1).pipe(
				Effect.flatMap((n) => (n < 2 ? Effect.die(pgError("55P03")) : Effect.succeed(n))),
				retryTransient(fast)
			)
			expect(result).toBe(2)
		})
	)
})

// ============================================================================
// #228: a connection error from the driver is transient
// ============================================================================

/**
 * A SqlError as the driver reports a lost connection: reason ConnectionError,
 * its cause a plain Error with no SQLSTATE and no socket code.
 */
const connectionError = (message: string) =>
	new SqlError({ reason: new ConnectionError({ cause: new Error(message), message }) })

const retired = () => connectionError("Connection retired after unconfirmed cancellation")

describe("#228: connection errors", () => {
	it("#228: a connection retired after an unconfirmed cancellation is transient", () => {
		const error = retired()
		expect(isTransientError(error)).toBe(true)
		expect(isTransientError({ _tag: "PersistedStorageError", cause: error })).toBe(true)
		expect(isTransientError(new Error("append failed", { cause: error }))).toBe(true)
		expect(transientCode(Cause.fail(error))).toEqual(Option.some("ConnectionError"))
	})

	it("#228: a ConnectionError is transient whatever its message", () => {
		const error = connectionError("socket closed by peer")
		expect(isTransientError(error)).toBe(true)
		expect(transientCode(Cause.fail(error))).toEqual(Option.some("ConnectionError"))
	})

	it.effect("#228: retryTransient retries a retired connection until the work succeeds", () =>
		Effect.gen(function* () {
			const attempts = yield* Ref.make(0)
			const work = Ref.updateAndGet(attempts, (n) => n + 1).pipe(
				Effect.flatMap((n) => (n < 3 ? Effect.fail(retired()) : Effect.succeed("done")))
			)
			const fiber = yield* work.pipe(retryTransient({ label: "test" }), Effect.forkChild)
			yield* TestClock.adjust("10 minutes")
			const result = yield* Fiber.join(fiber)
			expect(result).toBe("done")
			expect(yield* Ref.get(attempts)).toBe(3)
		})
	)

	it.effect("#228: an AuthenticationError and an ended transaction stay non-transient", () =>
		Effect.gen(function* () {
			const authentication = new SqlError({
				reason: new AuthenticationError({
					cause: new Error("password authentication failed"),
					message: "password authentication failed",
				}),
			})
			const ended = new SqlError({
				reason: new UnknownError({
					cause: new Error("the transaction has already ended"),
					message: "the transaction has already ended",
				}),
			})
			expect(isTransientError(authentication)).toBe(false)
			expect(isTransientError(ended)).toBe(false)

			const attempts = yield* Ref.make(0)
			const exit = yield* Ref.update(attempts, (n) => n + 1).pipe(
				Effect.andThen(Effect.fail(authentication)),
				retryTransient({ label: "test", schedule: Schedule.recurs(10) }),
				Effect.exit
			)
			expect(Exit.isFailure(exit) && Cause.findErrorOption(exit.cause)).toEqual(
				Option.some(authentication)
			)
			expect(yield* Ref.get(attempts)).toBe(1)
		})
	)
})

describe("#366: the projector's retry", () => {
	it("#366: the projector's retry still tells transient from final", () => {
		const transient: ReadonlyArray<unknown> = [
			new SqlError({ reason: new ConnectionError({ cause: new Error("socket closed") }) }),
			new SqlError({ reason: new DeadlockError({ cause: new Error("deadlock") }) }),
			{ code: "40001" },
			{ code: "08006" },
			pgError("ECONNRESET"),
		]
		const final: ReadonlyArray<unknown> = [
			{ code: "23505" },
			new Error("syntax error"),
			// SQLite's lock is not waited out: a LockTimeoutError with no code is final.
			new SqlError({ reason: new LockTimeoutError({ cause: new Error("database is locked") }) }),
		]
		for (const value of transient) {
			expect(isTransientError(value)).toBe(true)
			expect(isTransientError(new Error("wrapped", { cause: value }))).toBe(true)
		}
		for (const value of final) {
			expect(isTransientError(value)).toBe(false)
			expect(isTransientError(new Error("wrapped", { cause: value }))).toBe(false)
		}
	})
})
