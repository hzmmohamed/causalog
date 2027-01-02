/**
 * #223 (C12): what the harness's Worker bundles in place of `@effect/vitest`. The conformance suite and `Planted.ts`
 * register their cases through `describe` and `it` as under vitest; here each registration is collected, with its
 * title (the `describe`s it is in, then its name), whether it runs, and how: `it.effect` in a scope with the test
 * clock and console, as `@effect/vitest` runs it, `it.live` and `it.scopedLive` in a scope with the live clock. The
 * Worker then runs each collected case on an object of its own (`Worker.ts`).
 *
 * `expect` is a small one of its own, with the matchers the suite uses and vitest's meaning for each: `toEqual`
 * compares by value and leaves out properties whose value is `undefined`, `toMatchObject` compares the properties the
 * expected value names. A matcher it lacks fails the case, naming the matcher.
 */
import { Cause, Effect, Exit, Layer } from "effect"
import * as TestClock from "effect/testing/TestClock"
import * as TestConsole from "effect/testing/TestConsole"

/** How a collected case runs. */
type Kind = "plain" | "effect" | "live"

/** One case as registered. */
export interface Collected {
	readonly title: ReadonlyArray<string>
	/** `false` for a case registered as skipped (`skip`, `skipIf(true)`, `runIf(false)`, or in a skipped `describe`). */
	readonly runs: boolean
	/** Registered through `fails`: it passes when its body fails. */
	readonly fails: boolean
	readonly kind: Kind
	readonly body: (...args: Array<unknown>) => unknown
}

/** The cases registered when no collection runs: those of a module's top level, as `Planted.ts`'s. */
export const atLoad: Array<Collected> = []

let sink: Array<Collected> = atLoad
let path: Array<string> = []
let skipped = false

/** Every case `register` registers, in order. */
export const collect = (register: () => void): ReadonlyArray<Collected> => {
	const before = { sink, path, skipped }
	sink = []
	path = []
	skipped = false
	try {
		register()
		return sink
	} finally {
		;({ sink, path, skipped } = before)
	}
}

// ---------------------------------------------------------------------------
// describe and it
// ---------------------------------------------------------------------------

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the registrars stand in for vitest's, typed there
type Any = any

const describeAs = (skip: boolean) => (name: string, body?: () => void) => {
	const before = { path, skipped }
	path = [...path, name]
	skipped = skipped || skip
	try {
		body?.()
	} finally {
		;({ path, skipped } = before)
	}
}

export const describe: Any = Object.assign(describeAs(false), {
	skip: describeAs(true),
	only: describeAs(false),
	skipIf: (condition: unknown) => describeAs(Boolean(condition)),
	runIf: (condition: unknown) => describeAs(!condition),
})

const register = (kind: Kind, skip: boolean, fails: boolean) => (name: string, body: (...args: Array<unknown>) => unknown) => {
	sink.push({ title: [...path, name], runs: !skipped && !skip, fails, kind, body })
}

const tester = (kind: Kind) =>
	Object.assign(register(kind, false, false), {
		skip: register(kind, true, false),
		only: register(kind, false, false),
		fails: register(kind, false, true),
		skipIf: (condition: unknown) => register(kind, Boolean(condition), false),
		runIf: (condition: unknown) => register(kind, !condition, false),
	})

export const it: Any = Object.assign(tester("plain"), {
	effect: tester("effect"),
	live: tester("live"),
	scopedLive: tester("live"),
	scoped: tester("effect"),
})

export const test = it

// ---------------------------------------------------------------------------
// Running a case
// ---------------------------------------------------------------------------

const TestEnv = Layer.mergeAll(TestConsole.layer, TestClock.layer())

/** What running a case's body gave: passed, or failed with its message. */
export type Outcome = { readonly passed: true } | { readonly passed: false; readonly message: string }

const messageOf = (error: unknown): string =>
	error instanceof Error ? `${error.name}: ${error.message}` : typeof error === "string" ? error : JSON.stringify(error)

/**
 * Runs `c`'s body as `@effect/vitest` runs it, `provide` applied to its effect (what the store layers need); a case
 * registered through `fails` passes when its body fails.
 */
export const run = async (
	c: Collected,
	provide: <A, E>(effect: Effect.Effect<A, E, never>) => Effect.Effect<A, E, never>
): Promise<Outcome> => {
	const context = { signal: new AbortController().signal, onTestFinished: () => {}, skip: () => {} }
	let outcome: Outcome
	if (c.kind === "plain") {
		try {
			await c.body(context)
			outcome = { passed: true }
		} catch (error) {
			outcome = { passed: false, message: messageOf(error) }
		}
	} else {
		const effect = Effect.suspend(() => c.body(context) as Effect.Effect<unknown, unknown, never>).pipe(
			Effect.scoped,
			c.kind === "effect" ? Effect.provide(TestEnv) : (self) => self,
			provide
		)
		const exit = await Effect.runPromiseExit(effect)
		outcome = Exit.isSuccess(exit) ? { passed: true } : { passed: false, message: Cause.pretty(exit.cause) }
	}
	if (!c.fails) return outcome
	return outcome.passed ? { passed: false, message: "expected the case to fail (it.fails), and it passed" } : { passed: true }
}

// ---------------------------------------------------------------------------
// expect
// ---------------------------------------------------------------------------

const show = (value: unknown): string => {
	const seen = new WeakSet<object>()
	try {
		return (
			JSON.stringify(value, (_, v: unknown) => {
				if (typeof v === "bigint") return `${v}n`
				if (typeof v === "undefined") return "<undefined>"
				if (v !== null && typeof v === "object") {
					if (seen.has(v)) return "<cycle>"
					seen.add(v)
					if (v instanceof Map) return { "<Map>": [...v.entries()] }
					if (v instanceof Set) return { "<Set>": [...v.values()] }
				}
				return v
			}) ?? String(value)
		)
	} catch {
		return String(value)
	}
}

const tagOf = (value: unknown) => Object.prototype.toString.call(value)

const isIterableObject = (value: object): value is Iterable<unknown> =>
	typeof (value as { [Symbol.iterator]?: unknown })[Symbol.iterator] === "function"

const ownKeys = (value: object, all: boolean): Array<string | symbol> =>
	[...Object.keys(value), ...Object.getOwnPropertySymbols(value).filter((s) => Object.prototype.propertyIsEnumerable.call(value, s))].filter(
		(key) => all || (value as Record<string | symbol, unknown>)[key] !== undefined
	)

const bytesOf = (v: ArrayBuffer | ArrayBufferView) =>
	v instanceof ArrayBuffer ? new Uint8Array(v) : new Uint8Array(v.buffer, v.byteOffset, v.byteLength)

/**
 * vitest's `toEqual`: by value, recursively; a property whose value is `undefined` is as if absent, and so is a hole
 * of a sparse array. With `strict`, vitest's `toStrictEqual`: such a property counts, a hole differs from
 * `undefined`, and both sides have the same prototype.
 */
const equals = (a: unknown, b: unknown, strict = false, seen: Array<[unknown, unknown]> = []): boolean => {
	if (Object.is(a, b)) return true
	if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false
	if (tagOf(a) !== tagOf(b)) return false
	if (strict && Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false
	if (seen.some(([x, y]) => x === a && y === b)) return true
	const within: Array<[unknown, unknown]> = [...seen, [a, b]]
	if (a instanceof Date) return a.getTime() === (b as Date).getTime()
	if (a instanceof RegExp) return String(a) === String(b)
	if (a instanceof Error && b instanceof Error && (a.message !== b.message || a.name !== b.name)) return false
	if (a instanceof ArrayBuffer || ArrayBuffer.isView(a)) {
		const x = bytesOf(a)
		const y = bytesOf(b as ArrayBuffer | ArrayBufferView)
		return x.length === y.length && x.every((byte, i) => byte === y[i])
	}
	if (Array.isArray(a)) {
		const other = b as Array<unknown>
		if (a.length !== other.length) return false
		for (let i = 0; i < a.length; i++) {
			if (strict && i in a !== i in other) return false
			if (!equals(a[i], other[i], strict, within)) return false
		}
	} else if (a instanceof Set) {
		const other = b as Set<unknown>
		if (a.size !== other.size) return false
		return [...a].every((item) => other.has(item) || [...other].some((o) => equals(item, o, strict, within)))
	} else if (a instanceof Map) {
		const other = b as Map<unknown, unknown>
		if (a.size !== other.size) return false
		return [...a].every(([key, value]) => other.has(key) && equals(value, other.get(key), strict, within))
	} else if (isIterableObject(a) && isIterableObject(b as object)) {
		if (a.constructor !== (b as object).constructor) return false
		const x = [...a]
		const y = [...(b as Iterable<unknown>)]
		if (x.length !== y.length || !x.every((item, i) => equals(item, y[i], strict, within))) return false
	}
	const keysA = ownKeys(a, strict)
	const keysB = ownKeys(b, strict)
	if (keysA.length !== keysB.length) return false
	return keysA.every(
		(key) =>
			keysB.includes(key) &&
			equals((a as Record<string | symbol, unknown>)[key], (b as Record<string | symbol, unknown>)[key], strict, within)
	)
}

/** An object `toMatchObject` compares by the properties it names: not an array, a date, a pattern, an error or bytes. */
const isObjectWithKeys = (value: unknown): value is object =>
	value !== null &&
	typeof value === "object" &&
	!Array.isArray(value) &&
	!(value instanceof Date) &&
	!(value instanceof RegExp) &&
	!(value instanceof Error) &&
	!(value instanceof ArrayBuffer) &&
	!ArrayBuffer.isView(value) &&
	!(value instanceof Map) &&
	!(value instanceof Set)

/**
 * vitest's `toMatchObject`: an object matches by the properties `expected` names, recursively; an array element by
 * element, of the same length; a Map by the same keys and matching values, a Set by a matching element for each, both
 * of the same size; an error by its name, its message and the properties it names; bytes, a date or a pattern by
 * `toEqual`.
 */
const matches = (actual: unknown, expected: unknown): boolean => {
	if (Array.isArray(expected)) {
		return Array.isArray(actual) && actual.length === expected.length && expected.every((item, i) => matches(actual[i], item))
	}
	if (expected instanceof Map) {
		return (
			actual instanceof Map &&
			actual.size === expected.size &&
			[...expected].every(([key, value]) => actual.has(key) && matches(actual.get(key), value))
		)
	}
	if (expected instanceof Set) {
		return actual instanceof Set && actual.size === expected.size && [...expected].every((item) => [...actual].some((a) => matches(a, item)))
	}
	if (expected instanceof Error) {
		return (
			actual instanceof Error &&
			actual.name === expected.name &&
			actual.message === expected.message &&
			ownKeys(expected, true).every((key) => key in actual && matches((actual as never)[key], (expected as never)[key]))
		)
	}
	if (isObjectWithKeys(expected)) {
		if (actual === null || typeof actual !== "object") return false
		return ownKeys(expected, true).every(
			(key) =>
				key in (actual as object) &&
				matches((actual as Record<string | symbol, unknown>)[key], (expected as Record<string | symbol, unknown>)[key])
		)
	}
	return equals(actual, expected)
}

const contains = (actual: unknown, item: unknown): boolean => {
	if (typeof actual === "string") return actual.includes(String(item))
	if (actual !== null && typeof actual === "object" && isIterableObject(actual)) return [...actual].some((x) => x === item)
	return false
}

const lengthOf = (actual: unknown): unknown => (actual as { length?: unknown } | null | undefined)?.length

type Matcher = (actual: unknown, ...expected: Array<unknown>) => { readonly pass: boolean; readonly says: string }

const matchers: Record<string, Matcher> = {
	toBe: (actual, expected) => ({ pass: Object.is(actual, expected), says: `to be ${show(expected)}` }),
	toEqual: (actual, expected) => ({ pass: equals(actual, expected), says: `to equal ${show(expected)}` }),
	toStrictEqual: (actual, expected) => ({ pass: equals(actual, expected, true), says: `to strictly equal ${show(expected)}` }),
	toMatchObject: (actual, expected) => ({ pass: matches(actual, expected), says: `to match ${show(expected)}` }),
	toContain: (actual, item) => ({ pass: contains(actual, item), says: `to contain ${show(item)}` }),
	toHaveLength: (actual, length) => ({ pass: lengthOf(actual) === length, says: `to have length ${String(length)}` }),
	toBeDefined: (actual) => ({ pass: actual !== undefined, says: "to be defined" }),
	toBeUndefined: (actual) => ({ pass: actual === undefined, says: "to be undefined" }),
	toBeNull: (actual) => ({ pass: actual === null, says: "to be null" }),
	toBeTruthy: (actual) => ({ pass: Boolean(actual), says: "to be truthy" }),
	toBeFalsy: (actual) => ({ pass: !actual, says: "to be falsy" }),
	toBeGreaterThan: (actual, n) => ({ pass: (actual as number) > (n as number), says: `to be greater than ${String(n)}` }),
	toBeGreaterThanOrEqual: (actual, n) => ({ pass: (actual as number) >= (n as number), says: `to be at least ${String(n)}` }),
	toBeLessThan: (actual, n) => ({ pass: (actual as number) < (n as number), says: `to be less than ${String(n)}` }),
	toBeLessThanOrEqual: (actual, n) => ({ pass: (actual as number) <= (n as number), says: `to be at most ${String(n)}` }),
	toBeInstanceOf: (actual, type) => ({
		pass: actual instanceof (type as abstract new (...args: Array<never>) => unknown),
		says: `to be an instance of ${(type as { name?: string }).name ?? "?"}`,
	}),
	toMatch: (actual, pattern) => {
		// As vitest: a value that is not a string is an error, with `.not` too.
		if (typeof actual !== "string") throw new TypeError(`.toMatch() expects to receive a string, but got ${typeof actual}`)
		return {
			pass: pattern instanceof RegExp ? pattern.test(actual) : actual.includes(String(pattern)),
			says: `to match ${String(pattern)}`,
		}
	},
}

/** An assertion error, as vitest's reads. */
class AssertionError extends Error {
	override readonly name = "AssertionError"
}

const assertion = (actual: unknown, message: string | undefined, negated: boolean): Any =>
	new Proxy(
		{},
		{
			get: (_, key) => {
				if (key === "not") return assertion(actual, message, !negated)
				if (typeof key !== "string") return undefined
				const matcher = matchers[key]
				if (matcher === undefined) {
					return () => {
						throw new AssertionError(`matcher ${key} isn't supported in workerd`)
					}
				}
				return (...expected: Array<unknown>) => {
					const { pass, says } = matcher(actual, ...expected)
					if (pass === negated) {
						const prefix = message === undefined ? "" : `${message}: `
						throw new AssertionError(`${prefix}expected ${show(actual)} ${negated ? "not " : ""}${says}`)
					}
				}
			},
		}
	)

export const expect: Any = Object.assign((actual: unknown, message?: string) => assertion(actual, message, false), {
	fail: (message?: string): never => {
		throw new AssertionError(message ?? "expect.fail")
	},
	addEqualityTesters: () => {},
})

export const addEqualityTesters = (): void => {}
