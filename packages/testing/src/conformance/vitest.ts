/**
 * `@effect/vitest`'s `describe`, `expect` and `it`, as the contracts register their cases: within a suite that
 * lists known gaps (`Conformance.suite`'s `knownGaps`), a case whose title a gap names is registered through
 * the `.fails` variant of what it calls (`it.effect.fails` for `it.effect`). Every title registered is recorded,
 * with whether it runs or is skipped, and once the suite's last `describe` body is collected the suite is told
 * (`collect`'s `collected`), so a gap naming no case, or a skipped one, is an error at collection. Outside a suite
 * they are `@effect/vitest`'s own.
 *
 * vitest runs a `describe`'s body after the file's top level, so `describe` carries the suite into the bodies it
 * registers, and counts the bodies still to run.
 */
import * as Vitest from "@effect/vitest"

/** One suite being collected: its gaps by case title, and each title registered, `true` when it runs. */
interface Collecting {
	readonly gaps: ReadonlyMap<string, string>
	readonly registered: Map<string, boolean>
	/** `describe` bodies registered and not yet run. */
	pending: number
	finished: boolean
	readonly collected: (registered: ReadonlyMap<string, boolean>) => void
}

/** The suite a body registers into, and whether that body is skipped (a skipped `describe`, or within one). */
let current: { readonly suite: Collecting; readonly skipped: boolean } | undefined

/**
 * Runs `register` (which calls `describe`) as one suite with `gaps`; `collected` is called with every title
 * registered once the last `describe` body of the suite has run, and what it throws fails that collection.
 */
export const collect = (
	gaps: ReadonlyMap<string, string>,
	collected: (registered: ReadonlyMap<string, boolean>) => void,
	register: () => void
): void => {
	const suite: Collecting = { gaps, registered: new Map(), pending: 0, finished: false, collected }
	const before = current
	current = { suite, skipped: false }
	try {
		register()
	} finally {
		current = before
	}
}

/** A step of a path that registers what follows as not run as written: skipped, a todo, or failing already. */
const skips = (step: string): boolean =>
	step === "skip" || step === "todo" || step === "skipIf(true)" || step === "runIf(false)"

/** A condition step: `skipIf(false)` and `runIf(true)` register as the step before them would. */
const isCondition = (step: string): boolean => /^(skipIf|runIf)\(/.test(step)

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a registrar's members are reached by name
type Any = any

const at = (path: ReadonlyArray<string>): Any => path.reduce((registrar: Any, step) => registrar[step], Vitest.it)

/** `skipIf(condition)`, `runIf(condition)` or `each(table)` as a step of a path. */
const stepOf = (path: ReadonlyArray<string>, argument: unknown): ReadonlyArray<string> => {
	const last = path[path.length - 1] ?? ""
	const step = last === "skipIf" || last === "runIf" ? `${last}(${Boolean(argument)})` : `${last}(…)`
	return [...path.slice(0, -1), step]
}

/** `target`, the registrar `it` reaches by `path`, registering into the suite it is called in. */
const registrar = (target: Any, path: ReadonlyArray<string>): Any =>
	new Proxy(target, {
		get: (of, key) => {
			const value = Reflect.get(of, key)
			return typeof value === "function" && typeof key === "string" ? registrar(value, [...path, key]) : value
		},
		apply: (of, self, args: Array<unknown>) => {
			const [title] = args
			if (typeof title !== "string") {
				const result = Reflect.apply(of, self, args)
				return typeof result === "function" ? registrar(result, stepOf(path, title)) : result
			}
			if (current !== undefined) {
				const { suite, skipped } = current
				const runs = !skipped && !path.some(skips)
				suite.registered.set(title, (suite.registered.get(title) ?? false) || runs)
				const asWritten = !path.includes("fails") && !path.some((step) => step.endsWith("(…)"))
				if (runs && asWritten && suite.gaps.has(title))
					return Reflect.apply(at([...path.filter((step) => !isCondition(step)), "fails"]), undefined, args)
			}
			return Reflect.apply(of, self, args)
		},
	})

/** `target`, a `describe` reached by `path`, whose bodies register into the suite it is called in. */
const describer = (target: Any, path: ReadonlyArray<string>): Any =>
	new Proxy(target, {
		get: (of, key) => {
			const value = Reflect.get(of, key)
			return typeof value === "function" && typeof key === "string" ? describer(value, [...path, key]) : value
		},
		apply: (of, self, args: Array<unknown>) => {
			const within = current
			if (within === undefined || !args.some((arg) => typeof arg === "function")) {
				const result = Reflect.apply(of, self, args)
				return typeof result === "function" ? describer(result, stepOf(path, args[0])) : result
			}
			const { suite } = within
			const skipped = within.skipped || path.some(skips)
			// vitest runs a skipped body too, to collect its cases as skipped: it is waited for like any other, so
			// a suite whose last `describe` is skipped checks its gaps against that `describe`'s cases as well.
			suite.pending++
			const carried = args.map((arg) =>
				typeof arg === "function"
					? (...inner: Array<unknown>) => {
							const before = current
							current = { suite, skipped }
							try {
								return arg(...inner)
							} finally {
								current = before
								suite.pending--
								if (suite.pending === 0 && !suite.finished) {
									suite.finished = true
									suite.collected(suite.registered)
								}
							}
						}
					: arg
			)
			return Reflect.apply(of, self, carried)
		},
	})

export const describe: typeof Vitest.describe = describer(Vitest.describe, [])
export const it: typeof Vitest.it = registrar(Vitest.it, [])
export const expect = Vitest.expect
