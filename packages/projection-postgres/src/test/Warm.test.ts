/**
 * Reducers kept warm, in memory (QL03b, `reducers.md` §5): for every reducer
 * form of `WarmFixture.ts`, over 1,000 generated histories each, the warm
 * state (the intents of every event applied to `ModelTable` in any arrival
 * order, in any batching, some events delivered twice) answers as the
 * reference engine (the triple over the selected events) and as a fold cache
 * advanced batch by batch. Also: what is not warmable, and that a changed spec
 * or revision is a new table.
 */
import { describe, expect, it } from "@effect/vitest"
import { Schema as S } from "effect"
import * as fc from "fast-check"

import { combine } from "../../../projection/src/Combine.js"
import * as ModelTable from "../../../projection/src/internal/ModelTable.js"
import * as Warm from "../Warm.js"
import { queryKit } from "../../../causalog/src/Query.js"
import { arrivals, batchesOf, cached, intentsFor, outcome, paramsOf, plain, queries, reference, shop } from "./WarmFixture.js"

import type { AnyQuery } from "../../../causalog/src/QueryRegistry.js"

const RUNS = 1000

const planOf = (query: AnyQuery): Warm.WarmPlan => {
	const analysis = Warm.analyse(query)
	if (analysis._tag !== "Warmable") throw new Error(`${query.name}: ${analysis.reason}`)
	return analysis.plan
}

describe("reducers kept warm, in memory (QL03b)", () => {
	// Generated cases can pass vitest's 5 s default on CI's busy runner; 30 s is explicit (#427, #417).
	it.each(queries.map((q) => [q.name, q] as const))(
		"%s: the warm state answers as the reference and the fold cache, in any arrival order and batching",
		(_, query) => {
			const plan = planOf(query)
			fc.assert(
				fc.property(arrivals, ({ events, order, cuts, again }) => {
					// Any order (children before parents too), cut into batches, then some events again.
					const batches = [...batchesOf(order, cuts), again]
					const model = batches.reduce(
						(m, batch) => ModelTable.applyBatch(m, combine(batch.flatMap((e) => intentsFor(plan, events, e)))),
						ModelTable.empty
					)
					for (const params of paramsOf(query, events)) {
						const expected = outcome(() => reference(query, events, params))
						expect(outcome(() => Warm.answerFrom(plan, Warm.modelRows(plan, model, params)))).toEqual(expected)
						expect(outcome(() => cached(query, events, batchesOf(order, cuts), params))).toEqual(expected)
					}
				}),
				{ numRuns: RUNS }
			)
		},
		30_000
	)

	it("every fixture query is warmable", () => {
		expect(queries.map((q) => [q.name, Warm.analyse(q)._tag])).toEqual(queries.map((q) => [q.name, "Warmable"]))
	})

	it("one intent per event and key adds (a delta vector), and every main-row intent has the same insert part", () => {
		const plan = planOf(queries.find((q) => q.name === "Items")!)
		const [events] = fc.sample(arrivals, { numRuns: 1, seed: 7 })
		for (const e of events!.events) {
			const xs = intentsFor(plan, events!.events, e)
			const deltas = xs.filter((x) => x.kind === "delta")
			expect(new Set(deltas.map((d) => JSON.stringify(d.key))).size).toBe(deltas.length)
			for (const x of xs) if (x.kind === "upsert" && x.table === plan.table) expect(x.insert).toEqual({})
		}
	})
})

describe("warm tables: names and what is not warmable (QL03b)", () => {
	const { Query, Filter, Id } = queryKit(shop)

	it("a changed spec, or a new revision of a tag it reads, is a new table (DR-76)", () => {
		const make = (fold: (f: never) => unknown, registry = shop) =>
			queryKit(registry).Query.make("Prices", {
				description: "",
				params: { store: queryKit(registry).Id("StoreOpened") },
				sources: { template: (p) => queryKit(registry).Filter.tag("ItemListed").tracesTo(p.store, { via: "store" }) },
				fold: fold as never,
			}) as unknown as AnyQuery
		const a = planOf(make(((f: { sum: (t: string, s: string) => unknown }) => f.sum("ItemListed", "payload.price")) as never))
		const same = planOf(make(((f: { sum: (t: string, s: string) => unknown }) => f.sum("ItemListed", "payload.price")) as never))
		const b = planOf(make(((f: { min: (t: string, s: string) => unknown }) => f.min("ItemListed", "payload.price")) as never))
		expect(same.table).toBe(a.table)
		expect(b.table).not.toBe(a.table)
		const bumped = shop.revisePayload("ItemListed", {
			payload: S.Struct({ sku: S.String, price: S.Int, label: S.optional(S.String), featured: S.Boolean, size: S.optional(S.Int) }),
			upcast: (old) => old,
		})
		const c = planOf(make(((f: { sum: (t: string, s: string) => unknown }) => f.sum("ItemListed", "payload.price")) as never, bumped as never))
		expect(c.table).not.toBe(a.table)
		expect(a.table).toMatch(/^w_prices_[a-z0-9]{12}$/)
	})

	it("reports a fold that is not a reducer, a parameter outside an anchor, and an anyRole anchor", () => {
		const list = Query.make("Rows", {
			description: "",
			params: { store: Id("StoreOpened") },
			sources: { template: (p) => Filter.tag("ItemListed").tracesTo(p.store, { via: "store" }) },
			fold: (f) => f.list({ sku: "payload.sku" }),
		})
		expect(Warm.analyse(list as never)).toMatchObject({ _tag: "NotWarmable", reason: expect.stringContaining("not a reducer") })
		const inPredicate = Query.make("BySku", {
			description: "",
			params: { sku: S.String },
			sources: ({ sku }) => Filter.tag("ItemListed").where({ sku }),
			fold: (f) => f.count(),
		})
		expect(Warm.analyse(inPredicate as never)).toMatchObject({ _tag: "NotWarmable" })
		const anyRole = Query.make("AnyRole", {
			description: "",
			params: { store: Id("StoreOpened") },
			sources: ({ store }) => Filter.tag("ItemSold").tracesTo(store, { anyRole: "StoreOpened" }),
			fold: (f) => f.count(),
		})
		expect(Warm.analyse(anyRole as never)).toMatchObject({ _tag: "NotWarmable" })
		expect(plain(1)).toBe(1)
	})
})
