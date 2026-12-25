/**
 * QL03b's fixture: a shop (stores, items listed in them, promotions, sales of
 * items, refunds of sales), one query per reducer form (alone, excluded, in a
 * record, under `groupBy` with one- and two-hop paths, parameter-free), and
 * generated histories as stored events: stamps colliding often, events dated
 * before their parents (a refund before its sale), optional fields and
 * backlinks absent, strings outside the BMP and in U+E000–U+FFFF (code-point
 * order), a sale whose promotion is another store's.
 *
 * The reference answer of a query is its fold run over the events its sources
 * select (the in-memory triple, `Queries.run`'s reference engine); the warm
 * answer is read from the tables its intents write. The core's in-memory test
 * (`Warm.test.ts`) and the Postgres test (`@causalog/postgres`,
 * `src/test/projector/Warm.pg.test.ts`) share it.
 */
import { DateTime, Effect, Option, Schema as S } from "effect"
import * as fc from "fast-check"

import { inOrder } from "../../../causalog/src/Fold.js"
import { filterMatcher } from "../../../causalog/src/FilterMatch.js"
import { queryKit } from "../../../causalog/src/Query.js"
import * as Registry from "../../../causalog/src/Registry.js"
import * as Warm from "../Warm.js"

import type { Fold } from "../../../causalog/src/Fold.js"
import type { AnyEvent } from "../Lookup.js"
import type { DataIntent } from "../../../projection/src/Intent.js"
import type { AnyQuery } from "../../../causalog/src/QueryRegistry.js"

export const shop = Registry.define({
	Shop: {
		StoreOpened: { payload: { name: S.String }, oneFactPer: ["name"] },
		ItemListed: {
			payload: { sku: S.String, price: S.Int, label: S.optional(S.String), featured: S.Boolean },
			backlinks: { store: "StoreOpened" },
			oneFactPer: ["sku"],
		},
		PromoRun: { payload: { code: S.String }, backlinks: { store: "StoreOpened" }, oneFactPer: ["code"] },
		ItemSold: {
			payload: { qty: S.Int, note: S.optional(S.String) },
			backlinks: { item: "ItemListed", promo: Registry.optional("PromoRun") },
			oneFactPer: ["item", "qty"],
		},
		SaleRefunded: {
			payload: { reason: S.Literals(["DAMAGED", "LATE"]) },
			backlinks: { sale: "ItemSold" },
			oneFactPer: ["sale"],
		},
	},
})

const { Query, Filter, Id } = queryKit(shop)

const items = { template: (p: { readonly store: never }) => Filter.tag("ItemListed").tracesTo(p.store, { via: "store" }) }

const salesOf = (store: never) =>
	Filter.or(
		Filter.tag("ItemSold").tracesTo(store, { via: "item.store" }),
		Filter.tag("SaleRefunded").tracesTo(store, { via: "sale.item.store" })
	)

/* eslint-disable @typescript-eslint/no-explicit-any -- a table of queries, one per reducer form */
const itemQuery = (name: string, fold: (f: any) => any): AnyQuery =>
	Query.make(name, {
		description: name,
		params: { store: Id("StoreOpened") },
		sources: items as never,
		fold: fold as never,
		bound: { events: 1000 },
	}) as AnyQuery

const saleQuery = (name: string, fold: (f: any) => any): AnyQuery =>
	Query.make(name, {
		description: name,
		params: { store: Id("StoreOpened") },
		sources: (({ store }: { readonly store: never }) => salesOf(store)) as never,
		fold: fold as never,
		bound: { events: 1000 },
	}) as AnyQuery

/** One query per reducer form, by name. */
export const queries: ReadonlyArray<AnyQuery> = [
	// Each reducer alone, over a store's items (a template anchored by `store`).
	itemQuery("ExistsAny", (f) => f.exists()),
	itemQuery("CountAny", (f) => f.count()),
	itemQuery("ExistsTag", (f) => f.exists("ItemListed")),
	itemQuery("CountTag", (f) => f.count("ItemListed")),
	itemQuery("SumPrice", (f) => f.sum("ItemListed", "payload.price")),
	itemQuery("MinPrice", (f) => f.min("ItemListed", "payload.price")),
	itemQuery("MaxSku", (f) => f.max("ItemListed", "payload.sku")),
	itemQuery("MinId", (f) => f.min("ItemListed", "id")),
	itemQuery("MaxAt", (f) => f.max("ItemListed", "occurredAt")),
	itemQuery("LatestSku", (f) => f.latest("ItemListed", "payload.sku")),
	itemQuery("FirstStore", (f) => f.first("ItemListed", "backlinks.store")),
	itemQuery("LatestLabel", (f) => f.latest("ItemListed", "payload.label")),
	itemQuery("SetSku", (f) => f.set("ItemListed", "payload.sku")),
	itemQuery("SetLabel", (f) => f.set("ItemListed", "payload.label")),
	itemQuery("SetFeatured", (f) => f.set("ItemListed", "payload.featured")),
	itemQuery("Items", (f) =>
		f.all({
			n: f.count(),
			total: f.sum("ItemListed", "payload.price"),
			cheapest: f.min("ItemListed", "payload.price"),
			skus: f.set("ItemListed", "payload.sku"),
			nested: f.all({ first: f.first("ItemListed", "payload.sku"), last: f.latest("ItemListed", "occurredAt") }),
		})
	),
	// Each reducer under `exclude`, over a store's sales and their refunds (function sources).
	saleQuery("KeptExists", (f) => f.exists("ItemSold").exclude("SaleRefunded", "sale")),
	saleQuery("KeptCount", (f) => f.count("ItemSold").exclude("SaleRefunded", "sale")),
	saleQuery("KeptSum", (f) => f.sum("ItemSold", "payload.qty").exclude("SaleRefunded", "sale")),
	saleQuery("KeptMin", (f) => f.min("ItemSold", "payload.qty").exclude("SaleRefunded", "sale")),
	saleQuery("KeptMax", (f) => f.max("ItemSold", "occurredAt").exclude("SaleRefunded", "sale")),
	saleQuery("KeptLatest", (f) => f.latest("ItemSold", "payload.note").exclude("SaleRefunded", "sale")),
	saleQuery("KeptFirst", (f) => f.first("ItemSold", "backlinks.promo").exclude("SaleRefunded", "sale")),
	saleQuery("KeptSet", (f) => f.set("ItemSold", "id").exclude("SaleRefunded", "sale")),
	saleQuery("Sales", (f) =>
		f.all({
			sold: f.count("ItemSold"),
			qty: f.sum("ItemSold", "payload.qty"),
			kept: f.sum("ItemSold", "payload.qty").exclude("SaleRefunded", "sale"),
			refunded: f.exists("SaleRefunded"),
			reasons: f.set("SaleRefunded", "payload.reason"),
			promos: f.set("ItemSold", "backlinks.promo"),
			lastRefund: f.latest("SaleRefunded", "payload.reason"),
		})
	),
	// `groupBy`: one hop with the revoker's two-hop path; then the revoker given none.
	saleQuery("SalesByItem", (f) =>
		f.groupBy(
			"ItemListed",
			{ ItemSold: "item", SaleRefunded: "sale.item" },
			{
				n: f.count("ItemSold"),
				kept: f.sum("ItemSold", "payload.qty").exclude("SaleRefunded", "sale"),
				refunded: f.exists("SaleRefunded"),
				lastQty: f.latest("ItemSold", "payload.qty"),
				open: f.set("ItemSold", "id").exclude("SaleRefunded", "sale"),
				least: f.min("ItemSold", "payload.qty"),
			}
		)
	),
	saleQuery("OpenByItem", (f) =>
		f.groupBy("ItemListed", { ItemSold: "item" }, f.set("ItemSold", "id").exclude("SaleRefunded", "sale"))
	),
	// Parameter-free, grouped by a two-hop path, the revoker given none.
	Query.make("KeptByStore", {
		description: "Every store's kept quantity.",
		params: {},
		sources: () => Filter.tag(["ItemSold", "SaleRefunded"]),
		fold: (f) =>
			f.groupBy("StoreOpened", { ItemSold: "item.store" }, {
				kept: f.sum("ItemSold", "payload.qty").exclude("SaleRefunded", "sale"),
				n: f.count("ItemSold"),
				last: f.latest("ItemSold", "occurredAt"),
			}),
		bound: { events: 1000 },
	}) as AnyQuery,
	// Parameter-free and ungrouped.
	Query.make("AllItems", {
		description: "Every item.",
		params: {},
		sources: () => Filter.tag("ItemListed"),
		fold: (f) => f.all({ n: f.count(), skus: f.set("ItemListed", "payload.sku"), dearest: f.max("ItemListed", "payload.price") }),
		bound: { events: 1000 },
	}) as AnyQuery,
]
/* eslint-enable @typescript-eslint/no-explicit-any */

// ============================================================================
// Histories
// ============================================================================

/** An event as a store returns it, built by hand: ancestors, and the paths a role path reads. */
export interface FixtureEvent extends AnyEvent {
	readonly backlinkPaths: Readonly<Record<string, unknown>>
}

const strings = ["b-mug", "a-\u{1F600}", "a-｡", "c-cup", "Z", ""] as const

/** A generated history: events, in an order a store could take (parents first). */
export const history: fc.Arbitrary<ReadonlyArray<FixtureEvent>> = fc
	.record({
		stores: fc.integer({ min: 1, max: 3 }),
		rows: fc.array(
			fc.record({
				tag: fc.constantFrom("ItemListed", "ItemListed", "PromoRun", "ItemSold", "ItemSold", "ItemSold", "SaleRefunded", "SaleRefunded"),
				at: fc.integer({ min: 0, max: 5 }),
				pick: fc.nat(),
				promo: fc.option(fc.nat(), { nil: undefined }),
				n: fc.integer({ min: -3, max: 9 }),
				s: fc.constantFrom(...strings),
				label: fc.option(fc.constantFrom(...strings), { nil: undefined }),
				featured: fc.boolean(),
				reason: fc.constantFrom("DAMAGED" as const, "LATE" as const),
			}),
			{ maxLength: 18 }
		),
	})
	.map(({ stores, rows }) => {
		const out: Array<FixtureEvent> = []
		const byId = new Map<string, FixtureEvent>()
		const add = (tag: string, i: number, at: number, payload: object, parents: Readonly<Record<string, string>>) => {
			const id = `${tag.slice(0, 2).toLowerCase()}${String(i).padStart(2, "0")}`
			const ancestors = new Set<string>()
			const paths: Record<string, unknown> = {}
			for (const [key, pid] of Object.entries(parents)) {
				const parent = byId.get(pid)!
				ancestors.add(pid)
				for (const a of parent.ancestors) ancestors.add(a)
				paths[key] = { _id: pid, ...parent.backlinkPaths }
			}
			const event = {
				id,
				tag,
				occurredAt: DateTime.makeUnsafe(1_700_000_000_000 + 1_000 * at),
				payload,
				backlinks: parents,
				ancestors: [...ancestors],
				backlinkPaths: paths,
				stored: { position: "" },
			} as unknown as FixtureEvent
			out.push(event)
			byId.set(id, event)
		}
		for (let i = 0; i < stores; i++) add("StoreOpened", i, i, { name: `s${i}` }, {})
		rows.forEach((row, j) => {
			const i = stores + j
			const of = (tag: string) => out.filter((e) => e.tag === tag)
			const pick = (tag: string, n: number) => {
				const xs = of(tag)
				return xs.length === 0 ? undefined : xs[n % xs.length]!.id
			}
			switch (row.tag) {
				case "ItemListed":
				case "PromoRun": {
					const store = pick("StoreOpened", row.pick)!
					if (row.tag === "PromoRun") add("PromoRun", i, row.at, { code: row.s }, { store })
					else
						add("ItemListed", i, row.at, { sku: row.s, price: row.n, featured: row.featured, ...(row.label === undefined ? {} : { label: row.label }) }, { store })
					break
				}
				case "ItemSold": {
					const item = pick("ItemListed", row.pick)
					if (item === undefined) break
					const promo = row.promo === undefined ? undefined : pick("PromoRun", row.promo)
					add("ItemSold", i, row.at, { qty: row.n, ...(row.label === undefined ? {} : { note: row.label }) }, { item, ...(promo === undefined ? {} : { promo }) })
					break
				}
				case "SaleRefunded": {
					const sale = pick("ItemSold", row.pick)
					if (sale === undefined) break
					add("SaleRefunded", i, row.at, { reason: row.reason }, { sale })
					break
				}
			}
		})
		return out
	})

/** A history, one arrival order of it (any, parents not first), its batches, and events delivered twice. */
export const arrivals = history.chain((events) =>
	fc.record({
		events: fc.constant(events),
		order: fc.shuffledSubarray([...events], { minLength: events.length, maxLength: events.length }),
		cuts: fc.array(fc.boolean(), { minLength: events.length, maxLength: events.length }),
		again: fc.subarray([...events]),
	})
)

/** Splits `xs` before every index whose cut is set. */
export const batchesOf = <A>(xs: ReadonlyArray<A>, cuts: ReadonlyArray<boolean>): ReadonlyArray<ReadonlyArray<A>> => {
	const out: Array<Array<A>> = []
	xs.forEach((x, i) => {
		if (out.length === 0 || cuts[i] === true) out.push([x])
		else out[out.length - 1]!.push(x)
	})
	return out
}

// ============================================================================
// Answers
// ============================================================================

/** The parameter values to ask a query at: every store, or none. */
export const paramsOf = (query: AnyQuery, events: ReadonlyArray<FixtureEvent>): ReadonlyArray<Readonly<Record<string, string>>> =>
	Warm.analyse(query)._tag === "Warmable" && (Warm.analyse(query) as { plan: Warm.WarmPlan }).plan.params.length === 0
		? [{}]
		: [...events.filter((e) => e.tag === "StoreOpened").map((e) => ({ store: e.id })), { store: "st99" }]

/** The reference: the fold over the events the sources select, in `(occurredAt, id)` order. */
export const reference = (query: AnyQuery, events: ReadonlyArray<FixtureEvent>, params: unknown): unknown => {
	const matches = filterMatcher(query.sources(params) as never)
	const selected = events.filter((e) =>
		matches({
			id: e.id,
			tag: e.tag,
			occurredAt: DateTime.toEpochMillis(e.occurredAt),
			payload: e.payload,
			ancestors: e.ancestors,
			backlinkPaths: e.backlinkPaths,
		})
	)
	const byId = new Map<string, FixtureEvent>(events.map((e) => [e.id as string, e]))
	return (query.fold as Fold<unknown, never>).run(inOrder(selected) as never, { lookup: (id) => byId.get(id) as never })
}

/** The answer a fold cache gives: the fold's incremental state advanced batch by batch, as `Queries.run` does. */
export const cached = (
	query: AnyQuery,
	events: ReadonlyArray<FixtureEvent>,
	batches: ReadonlyArray<ReadonlyArray<FixtureEvent>>,
	params: unknown
): unknown => {
	const matches = filterMatcher(query.sources(params) as never)
	const byId = new Map<string, FixtureEvent>(events.map((e) => [e.id as string, e]))
	const incremental = (query.fold as Fold<unknown, never>).incremental!
	let state = incremental.empty()
	for (const batch of batches) {
		const selected = batch.filter((e) =>
			matches({
				id: e.id,
				tag: e.tag,
				occurredAt: DateTime.toEpochMillis(e.occurredAt),
				payload: e.payload,
				ancestors: e.ancestors,
				backlinkPaths: e.backlinkPaths,
			})
		)
		state = Option.getOrThrow(incremental.advance(state, inOrder(selected) as never, { lookup: (id) => byId.get(id) as never }))
	}
	return incremental.answer(state)
}

/** The intents of `event` for `plan`, its ancestors read from `events`. */
export const intentsFor = (plan: Warm.WarmPlan, events: ReadonlyArray<FixtureEvent>, event: FixtureEvent): ReadonlyArray<DataIntent> => {
	const byId = new Map<string, FixtureEvent>(events.map((e) => [e.id as string, e]))
	return Effect.runSync(intentsOfSafe(plan, event, (id) => Effect.succeed(byId.get(id))))
}

const intentsOfSafe = (plan: Warm.WarmPlan, event: FixtureEvent, fetch: Warm.Fetch) =>
	Warm.intentsOf(plan, event, fetch).pipe(Effect.orDie)

/** Option as `{ some }`, DateTime as ISO text: answers compare as JSON. */
export const plain = (value: unknown): unknown => {
	if (Option.isOption(value)) return Option.isSome(value) ? { some: plain(value.value) } : null
	if (DateTime.isDateTime(value)) return DateTime.formatIso(value)
	if (Array.isArray(value)) return value.map(plain)
	if (typeof value === "object" && value !== null) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plain(v)]))
	return value
}

/** A sum over a non-integer fails every engine alike: the outcome, as a value. */
export const outcome = (f: () => unknown): unknown => {
	try {
		return { ok: plain(f()) }
	} catch (e) {
		return { failed: (e as { readonly _tag?: string })._tag ?? String(e) }
	}
}
