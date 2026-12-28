/**
 * `@effect/vitest`'s `describe`, `expect` and `it`, as the contracts register their cases: within a suite that
 * lists known gaps (`Conformance.suite`'s `knownGaps`), a case whose title a gap names is registered through
 * the `.fails` variant of what it calls (`it.effect.fails` for `it.effect`), and every title registered is
 * seen, so a gap naming no case is found. Outside a suite they are `@effect/vitest`'s own.
 *
 * vitest runs a `describe`'s body after the file's top level, so `describe` carries the suite's gaps into the
 * bodies it registers.
 */
import * as Vitest from "@effect/vitest"

/** One suite's gaps: each gap's case title and why, and every case title registered so far. */
export interface Gaps {
	readonly gaps: ReadonlyMap<string, string>
	readonly seen: Set<string>
}

let current: Gaps | undefined

/** `run()`, with the cases it registers under `gaps`. */
export const within = <A>(gaps: Gaps | undefined, run: () => A): A => {
	const before = current
	current = gaps
	try {
		return run()
	} finally {
		current = before
	}
}

/** A step of a registrar's path that registers a case not run as written: skipped, a todo, or failing already. */
const notAsWritten = (step: string): boolean =>
	step === "skip" || step === "todo" || step === "fails" || step === "skipIf(true)" || step === "runIf(false)"

/** A condition step: `skipIf(false)` and `runIf(true)` register the case as the step before them would. */
const isCondition = (step: string): boolean => /^(skipIf|runIf)\(/.test(step)

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a registrar's members are reached by name
type Any = any

const at = (path: ReadonlyArray<string>): Any => path.reduce((registrar: Any, step) => registrar[step], Vitest.it)

/** `target`, the registrar `it` reaches by `path`, registering through the gaps of the suite it runs in. */
const registrar = (target: Any, path: ReadonlyArray<string>): Any =>
	new Proxy(target, {
		get: (of, key) => {
			const value = Reflect.get(of, key)
			return typeof value === "function" && typeof key === "string" ? registrar(value, [...path, key]) : value
		},
		apply: (of, self, args: Array<unknown>) => {
			const [title] = args
			if (typeof title !== "string") {
				// `skipIf(condition)`, `runIf(condition)`, `each(table)`: a registrar of its own.
				const result = Reflect.apply(of, self, args)
				const last = path[path.length - 1] ?? ""
				const step = last === "skipIf" || last === "runIf" ? `${last}(${Boolean(title)})` : `${last}(…)`
				return typeof result === "function" ? registrar(result, [...path.slice(0, -1), step]) : result
			}
			const gaps = current
			if (gaps !== undefined) {
				gaps.seen.add(title)
				if (gaps.gaps.has(title) && !path.some(notAsWritten) && !path.some((step) => step.endsWith("(…)")))
					return Reflect.apply(at([...path.filter((step) => !isCondition(step)), "fails"]), undefined, args)
			}
			return Reflect.apply(of, self, args)
		},
	})

/** `target`, a `describe` reached by `path`, whose bodies register under the gaps of the suite it is called in. */
const describer = (target: Any): Any =>
	new Proxy(target, {
		get: (of, key) => {
			const value = Reflect.get(of, key)
			return typeof value === "function" && typeof key === "string" ? describer(value) : value
		},
		apply: (of, self, args: Array<unknown>) => {
			const gaps = current
			const carried = args.map((arg) =>
				typeof arg === "function" ? (...inner: Array<unknown>) => within(gaps, () => arg(...inner)) : arg
			)
			const result = Reflect.apply(of, self, carried)
			return typeof result === "function" ? describer(result) : result
		},
	})

export const describe: typeof Vitest.describe = describer(Vitest.describe)
export const it: typeof Vitest.it = registrar(Vitest.it, [])
export const expect = Vitest.expect
