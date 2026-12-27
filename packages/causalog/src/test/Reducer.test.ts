/**
 * The reducers' laws (QL03a, `docs/architecture/reducers.md` §3.1, §6.2), checked once for the library rather
 * than per query: on generated events, for every triple of the kit, `add` commutes; `combine` is associative and
 * commutative on disjoint states and agrees with `add`; a semilattice's `combine` is idempotent and absorbs
 * overlapping batches; `addMany` is `add` folded; and the answer and witness of each are the same.
 */
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Option } from "effect"
import * as fc from "fast-check"

import { foldKit } from "../Fold.js"
import { compareCodePoints, ReducerKeyUnresolved, ReducerValueNotInteger, runBatched, stateOf, tripleOf } from "../Reducer.js"
import * as Reducers from "../Reducers.js"

import type { FoldContext } from "../Fold.js"
import type { ReducerEvent, Triple } from "../Reducer.js"

interface Ev extends ReducerEvent {
	readonly tag: "A" | "B" | "R" | "K"
	readonly payload: { readonly n?: number; readonly s?: string | null; readonly b: boolean }
	readonly backlinks: { readonly a?: string; readonly k?: string }
}

/** Keys (`K` events) every `A` and `B` names; `R` revokes an `A` or a `B` through `a`. */
const KEYS: ReadonlyArray<Ev> = ["k1", "k2", "k\u{1F600}"].map((id) => ({
	tag: "K",
	id,
	occurredAt: DateTime.makeUnsafe(0),
	payload: { b: false },
	backlinks: {},
}))

const strings = fc.constantFrom("", "a", "b", "｡", "\u{1F600}", "ab", "Z")

/** A history: `A`s and `B`s naming keys, `R`s revoking earlier ones; ids unique, stamps colliding often. */
const history: fc.Arbitrary<ReadonlyArray<Ev>> = fc
	.array(
		fc.record({
			tag: fc.constantFrom("A", "A", "B", "R"),
			at: fc.integer({ min: 0, max: 4 }),
			n: fc.option(fc.integer({ min: -5, max: 5 }), { nil: undefined }),
			s: fc.option(strings, { nil: undefined }),
			b: fc.boolean(),
			key: fc.integer({ min: 0, max: 2 }),
			target: fc.nat(),
			nullS: fc.boolean(),
		}),
		{ maxLength: 12 }
	)
	.map((rows) => {
		const out: Array<Ev> = []
		rows.forEach((row, i) => {
			const id = `${row.tag.toLowerCase()}${i}${i % 3 === 0 ? "\u{1F600}" : i % 3 === 1 ? "｡" : ""}`
			const occurredAt = DateTime.makeUnsafe(1_000 * row.at)
			if (row.tag === "R") {
				const candidates = out.filter((e) => e.tag === "A" || e.tag === "B")
				const target = candidates.length === 0 ? undefined : candidates[row.target % candidates.length]!.id
				out.push({ tag: "R", id, occurredAt, payload: { b: row.b }, backlinks: target === undefined ? {} : { a: target } })
			} else
				out.push({
					tag: row.tag as "A" | "B",
					id,
					occurredAt,
					payload: { ...(row.n === undefined ? {} : { n: row.n }), s: row.nullS && row.s === undefined ? null : row.s, b: row.b },
					backlinks: { k: KEYS[row.key]!.id },
				})
		})
		return out
	})

/** A permutation of `xs`, from a seed. */
const shuffled = <T>(xs: ReadonlyArray<T>, seed: number): ReadonlyArray<T> => {
	const out = [...xs]
	let state = seed >>> 0
	for (let i = out.length - 1; i > 0; i--) {
		state = (state * 1_103_515_245 + 12_345) >>> 0
		const j = state % (i + 1)
		;[out[i], out[j]] = [out[j]!, out[i]!]
	}
	return out
}

/** Option as `{ some }`, DateTime as ISO text: compared as JSON. */
const plain = (value: unknown): unknown => {
	if (Option.isOption(value)) return Option.isSome(value) ? { some: plain(value.value) } : null
	if (DateTime.isDateTime(value)) return DateTime.formatIso(value)
	if (Array.isArray(value)) return value.map(plain)
	if (typeof value === "object" && value !== null)
		return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plain(v)]))
	return value
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the laws run over every reducer, untyped
const f = foldKit<any>() as any

/** What `thunk` throws; a test failure when it throws nothing. */
const thrown = (thunk: () => unknown): unknown => {
	try {
		thunk()
	} catch (error) {
		return error
	}
	throw new Error("expected a throw")
}

/** Every reducer of the kit, by name: each alone, under `exclude`, in `all` and under `groupBy`. */
const reducers: ReadonlyArray<readonly [string, unknown]> = (() => {
	const base: ReadonlyArray<readonly [string, () => unknown]> = [
		["exists(A)", () => f.exists("A")],
		["count(A)", () => f.count("A")],
		["sum(A, n)", () => f.sum("A", "payload.n")],
		["min(A, n)", () => f.min("A", "payload.n")],
		["max(A, s)", () => f.max("A", "payload.s")],
		["min(A, occurredAt)", () => f.min("A", "occurredAt")],
		["latest(A, s)", () => f.latest("A", "payload.s")],
		["first(A, parents.k)", () => f.first("A", "backlinks.k")],
		["latest(A, id)", () => f.latest("A", "id")],
		["set(A, s)", () => f.set("A", "payload.s")],
		["set(A, b)", () => f.set("A", "payload.b")],
	]
	return [
		["exists()", f.exists()],
		["count()", f.count()],
		...base.map(([name, make]) => [name, make()] as const),
		...base.map(([name, make]) => [`${name}.exclude(R, a)`, (make() as { exclude: (r: string, k: string) => unknown }).exclude("R", "a")] as const),
		[
			"all",
			f.all({
				n: f.count(),
				open: f.set("A", "id").exclude("R", "a"),
				last: f.latest("B", "payload.n"),
				any: f.exists("B").exclude("R", "a"),
			}),
		],
		[
			"groupBy(K, { A: k, B: k })",
			f.groupBy("K", { A: "k", B: "k" }, { n: f.count("A"), kept: f.sum("B", "payload.n").exclude("R", "a"), s: f.max("A", "payload.s") }),
		],
		["groupBy(K, { A: k, R: a.k })", f.groupBy("K", { A: "k", R: "a.k" }, f.set("A", "id").exclude("R", "a"))],
	]
})()

const answerOf = (t: Triple<unknown>, events: ReadonlyArray<Ev>, ctx: FoldContext) =>
	JSON.stringify([plain(t.answer(stateOf(t, events, ctx))), t.witness(stateOf(t, events, ctx))])

const show = (t: Triple<unknown>, s: ReturnType<typeof stateOf>) => JSON.stringify([plain(t.answer(s)), t.witness(s)])

describe("reducers: the laws of each triple (§3.1)", () => {
	for (const [name, fold] of reducers) {
		const triple = tripleOf(fold as never)!
		// Generated cases can pass vitest's 5 s default on CI's busy runner; 30 s is explicit (#427, #417).
		it(`${name}: add commutes, combine is associative and commutative and agrees with add${triple?.semilattice ? ", and is idempotent" : ""}`, () => {
			expect(triple).toBeDefined()
			fc.assert(
				fc.property(history, fc.integer(), fc.integer({ min: 0, max: 12 }), fc.integer({ min: 0, max: 12 }), (events, seed, i, j) => {
					const all = [...events, ...KEYS]
					const byId = new Map(all.map((e) => [e.id, e]))
					const ctx: FoldContext = { lookup: (id) => byId.get(id) }
					// The `sum` of generated values stays a safe integer.
					const expected = answerOf(triple, events, ctx)
					// add commutes: any order, the same answer and witness.
					expect(answerOf(triple, shuffled(events, seed), ctx)).toBe(expected)
					// addMany is add folded.
					expect(show(triple, triple.addMany(triple.empty, shuffled(events, seed + 1), ctx))).toBe(expected)
					// Three disjoint batches: combine is associative, commutative, and agrees with add.
					const order = shuffled(events, seed + 2)
					const [x, y] = [Math.min(i, j), Math.max(i, j)]
					const [a, b, c] = [order.slice(0, x), order.slice(x, y), order.slice(y)].map((batch) => stateOf(triple, batch, ctx)) as [
						ReturnType<typeof stateOf>,
						ReturnType<typeof stateOf>,
						ReturnType<typeof stateOf>,
					]
					const left = triple.combine(triple.combine(a, b), c)
					const right = triple.combine(a, triple.combine(b, c))
					expect(show(triple, left)).toBe(expected)
					expect(show(triple, right)).toBe(expected)
					expect(show(triple, triple.combine(b, a))).toBe(show(triple, triple.combine(a, b)))
					expect(show(triple, triple.combine(triple.empty, a))).toBe(show(triple, a))
					if (triple.semilattice) {
						// Idempotent: a state combined with itself, and overlapping batches (a duplicate delivery).
						const whole = stateOf(triple, events, ctx)
						expect(show(triple, triple.combine(whole, whole))).toBe(expected)
						expect(JSON.stringify([plain(runBatched(triple, [order.slice(0, y), order.slice(x)], ctx))])).toBe(
							JSON.stringify([JSON.parse(expected)[0]])
						)
					}
				}),
				{ numRuns: 300, seed: 20261213 }
			)
		}, 30_000)
	}
})

describe("reducers: answers", () => {
	const at = (ms: number) => DateTime.makeUnsafe(ms)
	const ev = (tag: Ev["tag"], id: string, ms: number, payload: Ev["payload"], backlinks: Ev["backlinks"] = {}): Ev => ({
		tag,
		id,
		occurredAt: at(ms),
		payload,
		backlinks,
	})
	const events = [
		ev("A", "a1", 2, { n: 3, s: "\u{1F600}", b: true }, { k: "k1" }),
		ev("A", "a2", 1, { n: 4, s: "｡", b: false }, { k: "k2" }),
		ev("A", "a3", 3, { s: null, b: false }, { k: "k1" }),
		ev("R", "r1", 0, { b: false }, { a: "a1" }),
	]
	const run = (fold: unknown) => plain((fold as { run: (e: ReadonlyArray<Ev>) => unknown }).run(events))

	it("each reducer's answer, empty and not (§2.2), strings by code point (§3.3)", () => {
		expect(run(f.exists("A"))).toBe(true)
		expect(run(f.exists("B"))).toBe(false)
		expect(run(f.count("A"))).toBe(3)
		expect(run(f.sum("A", "payload.n"))).toBe(7)
		expect(run(f.sum("B", "payload.n"))).toBe(0)
		expect(run(f.min("A", "payload.n"))).toEqual({ some: 3 })
		expect(run(f.max("A", "payload.s"))).toEqual({ some: "\u{1F600}" })
		expect(run(f.min("B", "payload.s"))).toBeNull()
		expect(run(f.latest("A", "payload.s"))).toEqual({ some: "\u{1F600}" })
		expect(run(f.first("A", "payload.s"))).toEqual({ some: "｡" })
		expect(run(f.set("A", "payload.s"))).toEqual(["｡", "\u{1F600}"])
		expect(run(f.set("A", "id").exclude("R", "a"))).toEqual(["a2", "a3"])
		expect(run(f.groupBy("K", { A: "k" }, f.count("A")))).toEqual({ k1: 2, k2: 1 })
		expect(Object.keys(run(f.groupBy("K", { A: "k" }, f.count("A"))) as object)).toEqual(["k1", "k2"].sort(compareCodePoints))
	})

	it("a sum over a non-integer is a defect; a groupBy path with an unknown ancestor too", () => {
		expect(() => f.sum("A", "payload.n").run([ev("A", "x", 0, { n: 1.5, b: true })])).toThrow(ReducerValueNotInteger)
		expect(() => f.groupBy("K", { R: "a.k" }, f.count()).run([ev("R", "r", 0, { b: true }, { a: "nowhere" })])).toThrow(
			ReducerKeyUnresolved
		)
	})

	it.fails("#499: the reducers' defects are named without the namespace's name", () => {
		const keys = Object.keys(Reducers)
		expect(["ValueNotInteger", "KeyUnresolved", "ReducerValueNotInteger", "ReducerKeyUnresolved"].filter((name) => keys.includes(name))).toEqual([
			"ValueNotInteger",
			"KeyUnresolved",
		])
		for (const [n, value] of [
			[1.5, 1.5],
			[2 ** 53, 9007199254740992],
		] as const) {
			const defect = thrown(() => f.sum("A", "payload.n").run([ev("A", "x", 0, { n, b: true })]))
			// @ts-expect-error #499: not built yet
			expect(defect).toBeInstanceOf(Reducers.ValueNotInteger)
			expect(defect).toMatchObject({ _tag: "ValueNotInteger", event: "x", value })
		}
		const unresolved = thrown(() => f.groupBy("K", { R: "a.k" }, f.count()).run([ev("R", "r", 0, { b: true }, { a: "nowhere" })]))
		// @ts-expect-error #499: not built yet
		expect(unresolved).toBeInstanceOf(Reducers.KeyUnresolved)
		expect(unresolved).toMatchObject({ _tag: "KeyUnresolved", path: "a.k" })
	})

	it("refuses selectors that are not data, and folds that are not reducers inside all or groupBy", () => {
		expect(() => f.latest("A", "payload.a.b")).toThrow(TypeError)
		expect(() => f.all({ x: f.list((e: Ev) => e.id) })).toThrow(TypeError)
		expect(() => f.all({ x: f.groupBy("K", { A: "k" }, f.count()) })).toThrow(TypeError)
	})
})
