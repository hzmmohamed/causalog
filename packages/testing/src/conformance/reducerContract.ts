/**
 * Reducers (`docs/architecture/reducers.md`): every reducer answers the same on every store. A small shop
 * domain (stores, items listed in them, sales of items, refunds of sales) is seeded with a refund that claims to
 * have happened before the sale it refunds, a field missing on some events, a non-BMP string (code-point order,
 * §3.3), and a sale run under a promotion (an optional backlink).
 *
 * Each query is checked three ways: its answer equals the literal expected here (so every store gives the same);
 * `Queries.run` equals the reference engine (`{ explain: true }` folds in process); and, on a store that offers
 * `ReducerSql` (Postgres, SQLite), the statement itself answers as the reference does, as of now and as of an
 * earlier position.
 */
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Option, Schema as S } from "effect"

import { EventStore, Queries, Registry } from "causalog"
import { DraftEventChain } from "causalog/store"
import { ReducerSql } from "causalog/store/authoring"
import { planReducers, queryKit } from "causalog/internal"
import type { EventIdBrand } from "causalog"

import type { ConformanceStore } from "./store.js"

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

/** Every value reducer over the items of a store. */
export const Items = Query.make("Items", {
	description: "What a store lists.",
	params: { store: Id("StoreOpened") },
	sources: { template: (p) => Filter.tag("ItemListed").tracesTo(p.store, { via: "store" }) },
	fold: (f) =>
		f.all({
			any: f.exists(),
			n: f.count(),
			total: f.sum("ItemListed", "payload.price"),
			cheapest: f.min("ItemListed", "payload.price"),
			dearest: f.max("ItemListed", "payload.price"),
			firstSku: f.first("ItemListed", "payload.sku"),
			lastSku: f.latest("ItemListed", "payload.sku"),
			maxSku: f.max("ItemListed", "payload.sku"),
			skus: f.set("ItemListed", "payload.sku"),
			labels: f.set("ItemListed", "payload.label"),
			lastLabel: f.latest("ItemListed", "payload.label"),
			featured: f.set("ItemListed", "payload.featured"),
			lastAt: f.latest("ItemListed", "occurredAt"),
			minId: f.min("ItemListed", "id"),
			store: f.first("ItemListed", "backlinks.store"),
		}),
	bound: { events: 100 },
})

const salesOf = (store: EventIdBrand<"StoreOpened">) =>
	Filter.or(
		Filter.tag("ItemSold").tracesTo(store, { via: "item.store" }),
		Filter.tag("SaleRefunded").tracesTo(store, { via: "sale.item.store" })
	)

/** Counts, sums and exclusions over the sales of a store and their refunds. */
export const Sales = Query.make("Sales", {
	description: "A store's sales.",
	params: { store: Id("StoreOpened") },
	sources: ({ store }) => salesOf(store),
	fold: (f) =>
		f.all({
			sold: f.count("ItemSold"),
			qty: f.sum("ItemSold", "payload.qty"),
			kept: f.sum("ItemSold", "payload.qty").exclude("SaleRefunded", "sale"),
			keptCount: f.count("ItemSold").exclude("SaleRefunded", "sale"),
			open: f.set("ItemSold", "id").exclude("SaleRefunded", "sale"),
			lastOpenQty: f.latest("ItemSold", "payload.qty").exclude("SaleRefunded", "sale"),
			anyKept: f.exists("ItemSold").exclude("SaleRefunded", "sale"),
			refunded: f.exists("SaleRefunded"),
			notes: f.set("ItemSold", "payload.note"),
			firstItem: f.first("ItemSold", "backlinks.item"),
			promos: f.set("ItemSold", "backlinks.promo"),
			reasons: f.set("SaleRefunded", "payload.reason"),
		}),
	bound: { events: 100 },
})

/** A single reducer as the whole fold: the sales not refunded. */
export const OpenSales = Query.make("OpenSales", {
	description: "A store's sales not refunded.",
	params: { store: Id("StoreOpened") },
	sources: ({ store }) => salesOf(store),
	fold: (f) => f.set("ItemSold", "id").exclude("SaleRefunded", "sale"),
	bound: { events: 100 },
})

/** `groupBy` over a one-hop path, with the revoker reaching the key by a two-hop one. */
export const SalesByItem = Query.make("SalesByItem", {
	description: "A store's sales, per item.",
	params: { store: Id("StoreOpened") },
	sources: ({ store }) => salesOf(store),
	fold: (f) =>
		f.groupBy(
			"ItemListed",
			{ ItemSold: "item", SaleRefunded: "sale.item" },
			{
				n: f.count("ItemSold"),
				kept: f.sum("ItemSold", "payload.qty").exclude("SaleRefunded", "sale"),
				refunded: f.exists("SaleRefunded"),
				lastQty: f.latest("ItemSold", "payload.qty"),
			}
		),
	bound: { events: 100 },
})

/** `groupBy` over a two-hop path, the revoker given none, a single inner reducer. */
export const KeptByStore = Query.make("KeptByStore", {
	description: "Every store's kept quantity.",
	params: {},
	sources: () => Filter.tag("ItemSold", "SaleRefunded"),
	fold: (f) =>
		f.groupBy("StoreOpened", { ItemSold: "item.store" }, f.sum("ItemSold", "payload.qty").exclude("SaleRefunded", "sale")),
	bound: { events: 1000 },
})

/** `list` as a record of selectors (DR-76): no SQL, the same on every store. */
export const SaleRows = Query.make("SaleRows", {
	description: "A store's sales, as rows.",
	params: { store: Id("StoreOpened") },
	sources: { template: (p) => Filter.tag("ItemSold").tracesTo(p.store, { via: "item.store" }) },
	fold: (f) => f.list({ qty: "payload.qty", item: "backlinks.item", note: "payload.note" }),
	bound: { events: 100 },
})

const T0 = 1_700_000_000_000
const at = (ms: number) => DateTime.makeUnsafe(T0 + ms)

/** Two stores and an empty one; four items; four sales; one refund dated before the sale it refunds. */
const seed = Effect.gen(function* () {
	const store = yield* EventStore
	const { ids } = yield* store.append(
		DraftEventChain.make(shop)
			.add("north", { tag: "StoreOpened", payload: { name: "North" }, backlinks: {}, occurredAt: at(0) })
			.add("south", { tag: "StoreOpened", payload: { name: "South" }, backlinks: {}, occurredAt: at(0) })
			.add("empty", { tag: "StoreOpened", payload: { name: "Empty" }, backlinks: {}, occurredAt: at(0) })
			.add("mug", (c) => ({
				tag: "ItemListed",
				payload: { sku: "b-mug", price: 5, label: "Mug", featured: true },
				backlinks: { store: c.refs.north },
				occurredAt: at(100),
			}))
			.add("smile", (c) => ({
				tag: "ItemListed",
				payload: { sku: "a-\u{1F600}", price: 7, featured: false },
				backlinks: { store: c.refs.north },
				occurredAt: at(300),
			}))
			.add("half", (c) => ({
				tag: "ItemListed",
				payload: { sku: "a-｡", price: 7, label: "Half", featured: false },
				backlinks: { store: c.refs.north },
				occurredAt: at(200),
			}))
			.add("cup", (c) => ({
				tag: "ItemListed",
				payload: { sku: "c-cup", price: 2, featured: false },
				backlinks: { store: c.refs.south },
				occurredAt: at(100),
			}))
			.add("promo", (c) => ({
				tag: "PromoRun",
				payload: { code: "SPRING" },
				backlinks: { store: c.refs.north },
				occurredAt: at(50),
			}))
			.add("saleA", (c) => ({
				tag: "ItemSold",
				payload: { qty: 2 },
				backlinks: { item: c.refs.mug },
				occurredAt: at(1_000),
			}))
			.add("saleB", (c) => ({
				tag: "ItemSold",
				payload: { qty: 3, note: "gift" },
				backlinks: { item: c.refs.mug, promo: c.refs.promo },
				occurredAt: at(2_000),
			}))
			.add("saleC", (c) => ({
				tag: "ItemSold",
				payload: { qty: 1 },
				backlinks: { item: c.refs.smile },
				occurredAt: at(500),
			}))
			.add("saleD", (c) => ({
				tag: "ItemSold",
				payload: { qty: 4, note: "bulk" },
				backlinks: { item: c.refs.cup },
				occurredAt: at(800),
			}))
	)
	const beforeRefund = (yield* store.captureContext({})).at
	const { ids: refund } = yield* store.append(
		DraftEventChain.make(shop).add("refund", {
			tag: "SaleRefunded",
			payload: { reason: "DAMAGED" },
			backlinks: { sale: ids.saleB },
			// Claims to be earlier than the sale it refunds: exclusion is by identity, never by time (§5.4).
			occurredAt: at(1_500),
		})
	)
	return { ...ids, refund: refund.refund, beforeRefund }
})

/** Option as `{ some }` or `null`, DateTime as ISO text: answers compare as JSON. */
const plain = (value: unknown): unknown => {
	if (Option.isOption(value)) return Option.isSome(value) ? { some: plain(value.value) } : null
	if (DateTime.isDateTime(value)) return DateTime.formatIso(value)
	if (Array.isArray(value)) return value.map(plain)
	if (typeof value === "object" && value !== null)
		return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plain(v)]))
	return value
}

type AnyQuery = Parameters<typeof Queries.run>[0]

export const describeReducerContract = (subject: ConformanceStore) => {
	describe(`${subject.name}: reducers (QL03a)`, () => {
		it.effect("every reducer answers the literal expected, on every store", () =>
			Effect.gen(function* () {
				const s = yield* seed
				const items = plain((yield* Queries.run(Items, { store: s.north })).value)
				expect(items).toEqual({
					any: true,
					n: 3,
					total: 19,
					cheapest: { some: 5 },
					dearest: { some: 7 },
					firstSku: { some: "b-mug" },
					lastSku: { some: "a-\u{1F600}" },
					// By code point: U+1F600 is after U+FF61 (JavaScript's `<` says otherwise).
					maxSku: { some: "b-mug" },
					skus: ["a-｡", "a-\u{1F600}", "b-mug"],
					labels: ["Half", "Mug"],
					lastLabel: { some: "Half" },
					featured: [false, true],
					lastAt: { some: DateTime.formatIso(at(300)) },
					minId: { some: [s.mug, s.smile, s.half].sort()[0] },
					store: { some: s.north },
				})
				expect(plain((yield* Queries.run(Items, { store: s.empty })).value)).toEqual({
					any: false,
					n: 0,
					total: 0,
					cheapest: null,
					dearest: null,
					firstSku: null,
					lastSku: null,
					maxSku: null,
					skus: [],
					labels: [],
					lastLabel: null,
					featured: [],
					lastAt: null,
					minId: null,
					store: null,
				})

				expect(plain((yield* Queries.run(Sales, { store: s.north })).value)).toEqual({
					sold: 3,
					qty: 6,
					kept: 3,
					keptCount: 2,
					open: [s.saleA, s.saleC].sort(),
					lastOpenQty: { some: 2 },
					anyKept: true,
					refunded: true,
					notes: ["gift"],
					firstItem: { some: s.smile },
					promos: [s.promo],
					reasons: ["DAMAGED"],
				})
				expect(plain((yield* Queries.run(OpenSales, { store: s.south })).value)).toEqual([s.saleD])
				expect(plain((yield* Queries.run(SalesByItem, { store: s.north })).value)).toEqual(
					Object.fromEntries(
						[
							[s.mug, { n: 2, kept: 2, refunded: true, lastQty: { some: 3 } }],
							[s.smile, { n: 1, kept: 1, refunded: false, lastQty: { some: 1 } }],
						].sort(([a], [b]) => ((a as string) < (b as string) ? -1 : 1))
					)
				)
				expect(plain((yield* Queries.run(KeptByStore, {})).value)).toEqual(
					Object.fromEntries([[s.north, 3], [s.south, 4]].sort(([a], [b]) => ((a as string) < (b as string) ? -1 : 1)))
				)
				expect(plain((yield* Queries.run(SaleRows, { store: s.north })).value)).toEqual([
					{ qty: 1, item: s.smile, note: undefined },
					{ qty: 2, item: s.mug, note: undefined },
					{ qty: 3, item: s.mug, note: "gift" },
				])
				// As of before the refund: nothing excluded.
				expect(plain((yield* Queries.run(OpenSales, { store: s.north }, { upTo: { position: s.beforeRefund } })).value)).toEqual(
					[s.saleA, s.saleB, s.saleC].sort()
				)
			}).pipe(Effect.provide(subject.layer(shop)))
		)

		it.effect("Queries.run answers as the reference engine, which explains it", () =>
			Effect.gen(function* () {
				const s = yield* seed
				const queries: ReadonlyArray<readonly [AnyQuery, unknown]> = [
					[Items, { store: s.north }],
					[Items, { store: s.empty }],
					[Sales, { store: s.north }],
					[Sales, { store: s.south }],
					[OpenSales, { store: s.north }],
					[SalesByItem, { store: s.north }],
					[KeptByStore, {}],
					[SaleRows, { store: s.north }],
				]
				for (const [query, params] of queries)
					for (const upTo of [undefined, s.beforeRefund]) {
						const options = upTo === undefined ? {} : { upTo: { position: upTo } }
						const answer = yield* Queries.run(query, params as never, options)
						const explained = yield* Queries.run(query, params as never, { ...options, explain: true })
						expect(plain(answer.value), query.name).toEqual(plain(explained.value))
						expect(explained.witness).toBeDefined()
					}
				// The witness names the refunded sale and its refund.
				const open = yield* Queries.run(OpenSales, { store: s.north }, { explain: true })
				expect(open.witness).toMatchObject({ _tag: "Excluded", excluded: [{ id: s.saleB, by: s.refund }] })
			}).pipe(Effect.provide(subject.layer(shop)))
		)

		it.effect("the store's statement, where it has one, answers as the reference", () =>
			Effect.gen(function* () {
				const s = yield* seed
				const sql = yield* Effect.serviceOption(ReducerSql)
				// The SQL stores provide it; a store without it (memory) answers by the reference engine only.
				if (/sqlite|postgres/i.test(subject.name)) expect(Option.isSome(sql)).toBe(true)
				if (Option.isNone(sql)) return
				const queries: ReadonlyArray<readonly [AnyQuery, unknown]> = [
					[Items, { store: s.north }],
					[Items, { store: s.empty }],
					[Sales, { store: s.north }],
					[OpenSales, { store: s.north }],
					[SalesByItem, { store: s.north }],
					[KeptByStore, {}],
				]
				for (const [query, params] of queries) {
					const planned = planReducers(query.fold.spec as never, shop)
					expect(Option.isSome(planned), query.name).toBe(true)
					if (Option.isNone(planned)) continue
					for (const upTo of [s.beforeRefund, (yield* Effect.flatMap(EventStore, (st) => st.captureContext({}))).at]) {
						const rows = yield* sql.value.answer(planned.value.statement, (query.sources as (p: unknown) => never)(params), { upTo })
						const reference = yield* Queries.run(query, params as never, { upTo: { position: upTo }, explain: true })
						expect(plain(planned.value.decode(rows)), query.name).toEqual(plain(reference.value))
					}
				}
			}).pipe(Effect.provide(subject.layer(shop)))
		)
	})
}
