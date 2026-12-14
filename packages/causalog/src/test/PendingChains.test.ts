import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect } from "effect"

import { buildPendingChains, isPending, sliceChain } from "../PendingChains.js"

import type { PersistedEvent } from "../EventChain.js"

const event = (id: string, backlinks: Record<string, string> = {}, day = 1): PersistedEvent =>
	({
		id,
		tag: "T",
		payload: {},
		backlinks,
		occurredAt: DateTime.makeUnsafe(`2026-01-0${day}T00:00:00Z`),
	}) as unknown as PersistedEvent

const ids = (chains: ReadonlyArray<{ readonly events: ReadonlyArray<PersistedEvent> }>) =>
	chains.map((c) => c.events.map((e) => String(e.id)))

describe("isPending", () => {
	const localOnly = new Set(["Draft"])
	it("is pending only when authored here, unacknowledged and not local-only", () => {
		expect(isPending({ isReplicated: false, isSynced: false, tag: "T" }, localOnly)).toBe(true)
		expect(isPending({ isReplicated: true, isSynced: false, tag: "T" }, localOnly)).toBe(false)
		expect(isPending({ isReplicated: false, isSynced: true, tag: "T" }, localOnly)).toBe(false)
		expect(isPending({ isReplicated: false, isSynced: false, tag: "Draft" }, localOnly)).toBe(false)
	})
})

describe("buildPendingChains", () => {
	// a → b; c; d → e, with e also under f (a second root of the same component)
	const rows = [
		event("a", {}, 1),
		event("b", { p: "a" }, 1),
		event("c", {}, 2),
		event("f", {}, 3),
		event("d", {}, 3),
		event("e", { d: "d", f: "f" }, 3),
	]

	it.effect("chains from each root, in row order, children not yet taken", () =>
		Effect.gen(function* () {
			const chains = yield* buildPendingChains(rows, { origin: "dev" })
			expect(ids(chains)).toEqual([["a", "b"], ["c"], ["f", "e"], ["d"]])
			expect(chains.every((c) => c.origin === "dev")).toBe(true)
			expect(new Set(chains.map((c) => c.chainId)).size).toBe(chains.length)
		})
	)

	it.effect("budgetBy chain: the budget counts built chains", () =>
		Effect.gen(function* () {
			const chains = yield* buildPendingChains(rows, { origin: "dev", maxChains: 3 })
			expect(ids(chains)).toEqual([["a", "b"], ["c"], ["f", "e"]])
		})
	)

	it.effect("budgetBy component: the budget counts causal components, before chains are built", () =>
		Effect.gen(function* () {
			// Components: {a, b}, {c}, {f, d, e}.
			const two = yield* buildPendingChains(rows, {
				origin: "dev",
				budgetBy: "component",
				maxChains: 2,
			})
			expect(ids(two)).toEqual([["a", "b"], ["c"]])
			const three = yield* buildPendingChains(rows, {
				origin: "dev",
				budgetBy: "component",
				maxChains: 3,
			})
			// The whole third component is taken, as the chains it builds.
			expect(ids(three)).toEqual([["a", "b"], ["c"], ["f", "e"], ["d"]])
		})
	)

	it.effect("budgetBy component: the window spans the whole component", () =>
		Effect.gen(function* () {
			const day3 = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-01-03T00:00:00Z"))
			const chains = yield* buildPendingChains(rows, {
				origin: "dev",
				budgetBy: "component",
				admit: ({ first }) => first >= day3,
			})
			expect(ids(chains)).toEqual([["f", "e"], ["d"]])
		})
	)
})

describe("chains within the hub's chain budgets (DR-22)", () => {
	// A shift recorded offline and a day of pings hung off it: one chain.
	const shift = event("s")
	const pings = Array.from({ length: 7 }, (_, i) => event(`p${i}`, { shift: "s" }))

	it.effect("cuts a chain over maxChainEvents into consecutive chains, each sent after the one it continues", () =>
		Effect.gen(function* () {
			const chains = yield* buildPendingChains([shift, ...pings], { origin: "dev", maxChainEvents: 3 })
			expect(ids(chains)).toEqual([["s", "p0", "p1"], ["p2", "p3", "p4"], ["p5", "p6"]])
			// The event budget then takes whole slices, the first always.
			const first = yield* buildPendingChains([shift, ...pings], { origin: "dev", maxChainEvents: 3, maxEvents: 5 })
			expect(ids(first)).toEqual([["s", "p0", "p1"]])
		})
	)

	it("cuts a chain so that no event is deeper than maxChainDepth inside its chain", () => {
		const list = Array.from({ length: 6 }, (_, i) => event(`l${i}`, i === 0 ? {} : { prev: `l${i - 1}` }))
		expect(sliceChain(list, undefined, 2).map((slice) => slice.map((e) => String(e.id)))).toEqual([
			["l0", "l1", "l2"],
			["l3", "l4", "l5"],
		])
		// Without limits, one chain.
		expect(sliceChain(list)).toHaveLength(1)
	})
})
