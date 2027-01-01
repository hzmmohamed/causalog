/**
 * #683 (C04a): every statement of the SQLite store fits a Cloudflare Durable Object, whose SQLite binds at most
 * 100 parameters a statement, takes statements of at most 100,000 bytes and nests expressions at most 100 deep.
 * A long append checked against a context, a read or subscription over many tags, a wide payload filter and the
 * reducers' statement all stay within those limits on `Sqlite.layer(registry, { maxBoundParameters: 100 })`, and
 * answer as the memory store or the reference engine does.
 *
 * Node's `node:sqlite` cannot set the depth limit, so "at most 90 conditions joined at one level of parentheses"
 * stands in for it here. The guards pin what Node runs today: the statements of a one-event append, and the indexes
 * a read by tag or by id uses.
 *
 * A spy on `Statement.CurrentTransformer` (as `DurableObject.test.ts` has) records the SQL and the parameters of
 * every statement.
 */
import { describe, expect, it } from "@effect/vitest"
import { SqliteClient } from "@effect/sql-sqlite-node"
import { DateTime, Effect, Layer, Option, Schema as S, Stream } from "effect"
import { SqlClient } from "effect/sql"
import * as Statement from "effect/sql/Statement"

import { DraftEventChain } from "../../../causalog/src/DraftEventChain.js"
import { EventStore } from "../../../causalog/src/EventStore.js"
import * as Filter from "../../../causalog/src/Filter.js"
import { Memory } from "../../../causalog/src/memory.js"
import * as Model from "../../../causalog/src/Model.js"
import * as Queries from "../../../causalog/src/Queries.js"
import * as Registry from "../../../causalog/src/Registry.js"
import { Sequenced } from "../../../causalog/src/StoreCapabilities.js"
import { SyncQueue } from "../../../causalog/src/SyncPorts.js"
import {
	Items,
	KeptByStore,
	OpenSales,
	SaleRows,
	Sales,
	SalesByItem,
	shop,
} from "../../../testing/src/conformance/reducerContract.js"
import { fitStatement } from "../FilterSql.js"
import { Sqlite } from "../index.js"

import type { Store } from "causalog/store"
import type { FilterExpr } from "../../../causalog/src/LineageEventFilter.js"

// ---------------------------------------------------------------------------
// The spy and the limits
// ---------------------------------------------------------------------------

interface Ran {
	readonly sql: string
	readonly params: ReadonlyArray<unknown>
}

/** Runs `effect` with a spy on every statement, pushing each one's SQL and parameters to `into`. */
const spiedInto =
	(into: Array<Ran>) =>
	<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
		effect.pipe(
			Effect.provideService(Statement.CurrentTransformer, (statement) => {
				const [sql, params] = statement.compile()
				into.push({ sql, params })
				return Effect.succeed(statement)
			})
		)

/**
 * The most conditions joined by `AND` or `OR` at one level of parentheses of `sql`, outside quoted text: `a AND
 * (b OR c OR d)` joins 2 at the outer level and 3 inside.
 */
const maxConditionsAtOneLevel = (sql: string): number => {
	const operators: Array<number> = [0]
	let most = 0
	const close = () => {
		const joined = operators.pop()!
		most = Math.max(most, joined === 0 ? 1 : joined + 1)
	}
	let i = 0
	while (i < sql.length) {
		const ch = sql[i]!
		if (ch === "'" || ch === '"') {
			const end = sql.indexOf(ch, i + 1)
			i = end === -1 ? sql.length : end + 1
			continue
		}
		if (ch === "(") operators.push(0)
		else if (ch === ")") {
			if (operators.length > 1) close()
		} else if (/[A-Za-z_]/.test(ch)) {
			const word = /^[A-Za-z_][A-Za-z0-9_]*/.exec(sql.slice(i))![0]
			if (/^(AND|OR)$/i.test(word)) operators[operators.length - 1]! += 1
			i += word.length
			continue
		}
		i += 1
	}
	while (operators.length > 0) close()
	return most
}

/** The largest parameter count, byte length and conditions at one level among `ran`. */
const limitsOf = (ran: ReadonlyArray<Ran>) => ({
	statements: ran.length,
	maxParams: Math.max(0, ...ran.map((r) => r.params.length)),
	maxBytes: Math.max(0, ...ran.map((r) => Buffer.byteLength(r.sql, "utf8"))),
	maxConditions: Math.max(0, ...ran.map((r) => maxConditionsAtOneLevel(r.sql))),
})

/** The store of `registry` with `options`, over a fresh in-memory database, its `SqlClient` beside it. */
const sqliteStore = (registry: Registry.Any, options?: Parameters<typeof Sqlite.layer>[1]) =>
	Layer.fresh(
		Layer.provideMerge(Sqlite.layer(registry, options), SqliteClient.layer({ filename: ":memory:" }))
	) as Layer.Layer<Store.Device | SqlClient.SqlClient, unknown>

const T0 = 1_700_000_000_000
const at = (ms: number) => DateTime.makeUnsafe(T0 + ms)

// ---------------------------------------------------------------------------
// C1: a long append against a context
// ---------------------------------------------------------------------------

const parcels = Registry.define({
	Shipping: {
		ParcelRegistered: { payload: { ref: S.String }, oneFactPer: ["ref"] },
		ParcelScanned: {
			payload: { scan: S.Number },
			backlinks: { parcel: Registry.optional("ParcelRegistered") },
			oneFactPer: ["scan"],
		},
	},
})

const scans = Filter.tag(parcels, "ParcelScanned")

/** A chain of one scan per number in `[from, from + count)`. */
const scansFrom = (from: number, count: number) => {
	let chain = DraftEventChain.make(parcels)
	for (let scan = from; scan < from + count; scan++)
		chain = chain.add({ tag: "ParcelScanned", payload: { scan }, backlinks: {} })
	return chain
}

// ---------------------------------------------------------------------------
// C2: a registry of 120 tags
// ---------------------------------------------------------------------------

const wideTags = Array.from({ length: 120 }, (_, i) => `T${String(i).padStart(3, "0")}`)

const wide = Registry.define({
	Wide: Object.fromEntries(
		wideTags.map((tag) => [tag, { payload: { n: S.Number, k: S.Number }, oneFactPer: ["n"] }])
	) as Record<string, { readonly payload: { readonly n: typeof S.Number; readonly k: typeof S.Number }; readonly oneFactPer: readonly ["n"] }>,
})

/** Event `n` of the 200: one of each tag first, then 80 more of `T000`. */
const wideEvent = (n: number) => ({
	tag: n < 120 ? wideTags[n]! : wideTags[0]!,
	payload: { n, k: n % 7 },
	backlinks: {},
	occurredAt: at(n),
})

const wideChain = (ns: ReadonlyArray<number>) => {
	let chain = DraftEventChain.make(wide)
	for (const n of ns) chain = chain.add(wideEvent(n) as never)
	return chain
}

const seedWide = Effect.flatMap(EventStore, (store) =>
	store.append(wideChain(Array.from({ length: 200 }, (_, n) => n)))
)

/** 50 ids of `T000` events no store holds: their chain is appended to a store of its own. */
const unheldIds = Effect.flatMap(EventStore, (store) =>
	store.append(wideChain(Array.from({ length: 50 }, (_, j) => 1_000 + j)))
).pipe(
	Effect.map((result) => result.all as ReadonlyArray<string>),
	Effect.provide(Memory.layer(wide))
)

/** The four wide filters: all 120 tags, 60 payload conditions, 250 ids, and an `and` of two of them. */
const wideFilters = (heldIds: ReadonlyArray<string>, unheld: ReadonlyArray<string>) => {
	const allTags = Filter.tag(wide, ...wideTags)
	const payload60 = Filter.tag(wide, wideTags[0]!).wherePredicate({
		or: Array.from({ length: 60 }, (_, j) => ({ "==": [{ var: "n" }, 120 + 2 * j] })),
	} as never)
	const ids250 = Filter.tag(wide, wideTags[0]!).only(...([...heldIds, ...unheld] as Array<never>))
	expect([...heldIds, ...unheld]).toHaveLength(250)
	const both = Filter.and(allTags, ids250)
	return { allTags, payload60, ids250, both } as Record<string, FilterExpr<Registry.Any, string>>
}

const idsOf = (events: Iterable<{ readonly id: string }>) => Array.from(events, (e) => e.id)

/** What `query`, `queryEncoded`, `count`, the subscription from the beginning and `captureContext` answer for `filter`. */
const answersOf = (filter: FilterExpr<Registry.Any, string>, watch: ReturnType<typeof spiedInto>) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		const query = idsOf(yield* watch(Stream.runCollect(store.query(filter))))
		const encoded = idsOf(yield* watch(Stream.runCollect(store.queryEncoded(filter))))
		const count = yield* watch(store.count(filter))
		const subscribed = yield* watch(
			Effect.scoped(
				Effect.flatMap(store.subscribe(filter, { from: "beginning" }), (delivered) =>
					Stream.runCollect(Stream.take(delivered, count))
				)
			).pipe(Effect.timeout("10 seconds"))
		)
		const context = yield* watch(store.captureContext({ read: filter }))
		const captured = idsOf(yield* watch(Stream.runCollect(context.streams.read)))
		return { query, encoded, count, subscribed: Array.from(subscribed, (d) => d.event.id), captured }
	})

/**
 * Everything C2 reads, on the store `layer` builds: each wide filter's answers, the unregistered tags, and (with
 * `pending`) the pending chains of the 120-tag filter.
 */
const wideReads = (
	layer: Layer.Layer<Store.Device, unknown>,
	unheld: ReadonlyArray<string>,
	watch: ReturnType<typeof spiedInto>,
	pending: boolean
) =>
	Effect.gen(function* () {
		const seeded = yield* seedWide
		const filters = wideFilters(seeded.all as ReadonlyArray<string>, unheld)
		const answers: Record<string, unknown> = {}
		for (const [name, filter] of Object.entries(filters)) answers[name] = yield* answersOf(filter, watch)
		const sequenced = yield* Sequenced
		answers.unregistered = yield* watch(sequenced.unregisteredTagsBetween!(0, 10_000))
		if (pending) {
			const queue = yield* SyncQueue
			const chains = yield* watch(queue.getPendingChains("device-a", { filter: filters.allTags! }))
			answers.pending = chains.map((chain) => chain.events.map((event) => event.id))
		}
		return answers
	}).pipe(Effect.provide(layer))

const noWatch: ReturnType<typeof spiedInto> = (effect) => effect

// ---------------------------------------------------------------------------
// C3: the reducer cases of the conformance suite
// ---------------------------------------------------------------------------

/** `reducerContract.ts`'s seed: two stores and an empty one; four items; four sales; one refund dated before its sale. */
const seedShop = Effect.gen(function* () {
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
			.add("saleA", (c) => ({ tag: "ItemSold", payload: { qty: 2 }, backlinks: { item: c.refs.mug }, occurredAt: at(1_000) }))
			.add("saleB", (c) => ({
				tag: "ItemSold",
				payload: { qty: 3, note: "gift" },
				backlinks: { item: c.refs.mug, promo: c.refs.promo },
				occurredAt: at(2_000),
			}))
			.add("saleC", (c) => ({ tag: "ItemSold", payload: { qty: 1 }, backlinks: { item: c.refs.smile }, occurredAt: at(500) }))
			.add("saleD", (c) => ({
				tag: "ItemSold",
				payload: { qty: 4, note: "bulk" },
				backlinks: { item: c.refs.cup },
				occurredAt: at(800),
			}))
	)
	const beforeRefund = (yield* store.captureContext({})).at
	yield* store.append(
		DraftEventChain.make(shop).add("refund", {
			tag: "SaleRefunded",
			payload: { reason: "DAMAGED" },
			backlinks: { sale: ids.saleB },
			occurredAt: at(1_500),
		})
	)
	return { ...ids, beforeRefund }
})

const shopKit = Model.kit(shop)

/** A record of 12 reducers (`Sales`' fold) over an `or` of 5 payload conditions. */
const FiveConditionSales = shopKit.Query.make("FiveConditionSales", {
	description: "The sales of one to four items, and the damaged refunds.",
	params: {},
	sources: () =>
		Filter.or(
			shopKit.Filter.tag("ItemSold").where({ qty: 1 }),
			shopKit.Filter.tag("ItemSold").where({ qty: 2 }),
			shopKit.Filter.tag("ItemSold").where({ qty: 3 }),
			shopKit.Filter.tag("ItemSold").where({ qty: 4 }),
			shopKit.Filter.tag("SaleRefunded").where({ reason: "DAMAGED" })
		),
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

/** Option as `{ some }` or `null`, DateTime as ISO text: answers compare as JSON (as `reducerContract.ts` does). */
const plain = (value: unknown): unknown => {
	if (Option.isOption(value)) return Option.isSome(value) ? { some: plain(value.value) } : null
	if (DateTime.isDateTime(value)) return DateTime.formatIso(value)
	if (Array.isArray(value)) return value.map(plain)
	if (typeof value === "object" && value !== null)
		return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plain(v)]))
	return value
}

type AnyQuery = Parameters<typeof Queries.run>[0]

// ---------------------------------------------------------------------------
// G2: a table of 1,000 events
// ---------------------------------------------------------------------------

const tagged = Registry.define({
	Test: {
		A: { payload: { n: S.Number }, oneFactPer: ["n"] },
		B: { payload: { n: S.Number }, oneFactPer: ["n"] },
		C: { payload: { n: S.Number }, oneFactPer: ["n"] },
		D: { payload: { n: S.Number }, oneFactPer: ["n"] },
		E: { payload: { n: S.Number }, oneFactPer: ["n"] },
	},
})

const fiveTags = ["A", "B", "C", "D", "E"] as const

/** The SELECTs among `ran` that read the events table itself. */
const selectsFromEvents = (ran: ReadonlyArray<Ran>) =>
	ran.filter((r) => /^\s*SELECT\b/i.test(r.sql) && /\bFROM\s+"?events"?(?![\w"])/i.test(r.sql))

// ---------------------------------------------------------------------------

describe("#683: the SQLite store within Durable Object limits", () => {
	it.effect(
		"#683: a long append against a context binds at most 100 parameters and still finds a conflict",
		() =>
			Effect.gen(function* () {
				const store = yield* EventStore
				const sql = yield* SqlClient.SqlClient
				const ran: Array<Ran> = []
				const watch = spiedInto(ran)
				const rows = Effect.map(
					sql<{ readonly n: number }>`SELECT count(*) AS n FROM events`,
					(r) => Number(r[0]!.n)
				)

				// Chains of 120 and of 300, each against a context captured just before it.
				for (const [from, count] of [[0, 120], [1_000, 300]] as const) {
					const context = yield* store.captureContext({ scans })
					const result = yield* watch(store.append(scansFrom(from, count), { validatedAgainst: context }))
					expect(result.appended).toHaveLength(count)
				}
				expect(yield* rows).toBe(420)

				// Another writer appends a scan the context's filter matches: the long append with the old context is refused.
				const stale = yield* store.captureContext({ scans })
				yield* store.append(scansFrom(5_000, 1))
				const refused = yield* watch(
					Effect.flip(store.append(scansFrom(2_000, 300), { validatedAgainst: stale }))
				)
				expect(refused._tag).toBe("ContextChanged")
				expect(yield* rows).toBe(421)

				// A chain holding 150 events already stored after the context's position does not conflict with itself.
				const before = yield* store.captureContext({ scans })
				yield* store.append(scansFrom(3_000, 150))
				const retried = yield* watch(store.append(scansFrom(3_000, 160), { validatedAgainst: before }))
				expect(retried.all).toHaveLength(160)
				expect(retried.appended).toHaveLength(10)
				expect(yield* rows).toBe(581)

				expect(ran.length).toBeGreaterThan(0)
				expect(limitsOf(ran).maxParams).toBeLessThanOrEqual(100)
			}).pipe(Effect.provide(sqliteStore(parcels, { maxBoundParameters: 100 }))),
		30_000
	)

	it.effect(
		"#683: a wide filter reads, counts and subscribes within the limits, as the memory store answers",
		() =>
			Effect.gen(function* () {
				const unheld = yield* unheldIds
				for (const localOnlyTags of [undefined, [wideTags[118]!, wideTags[119]!]]) {
					const options = localOnlyTags === undefined ? {} : { localOnlyTags }
					const pending = localOnlyTags !== undefined
					const ran: Array<Ran> = []
					const sqlite = yield* wideReads(
						sqliteStore(wide, { maxBoundParameters: 100, ...options }),
						unheld,
						spiedInto(ran),
						pending
					)
					const memory = yield* wideReads(Memory.layer(wide, options), unheld, noWatch, pending)
					expect(sqlite, `local-only tags: ${String(localOnlyTags)}`).toEqual(memory)

					const limits = limitsOf(ran)
					expect(limits.statements).toBeGreaterThan(0)
					expect(limits.maxParams).toBeLessThanOrEqual(100)
					expect(limits.maxBytes).toBeLessThanOrEqual(100_000)
					expect(limits.maxConditions).toBeLessThanOrEqual(90)
				}
			}),
		60_000
	)

	it.effect(
		"#683: every reducer answers within 100 parameters, as the reference engine does",
		() =>
			Effect.gen(function* () {
				const s = yield* seedShop
				const ran: Array<Ran> = []
				const watch = spiedInto(ran)
				const queries: ReadonlyArray<readonly [AnyQuery, unknown]> = [
					[Items, { store: s.north }],
					[Items, { store: s.empty }],
					[Sales, { store: s.north }],
					[Sales, { store: s.south }],
					[OpenSales, { store: s.north }],
					[SalesByItem, { store: s.north }],
					[KeptByStore, {}],
					[SaleRows, { store: s.north }],
					// The second set: 12 reducers over an `or` of 5 payload conditions.
					[FiveConditionSales as unknown as AnyQuery, {}],
				]
				for (const [query, params] of queries)
					for (const upTo of [undefined, s.beforeRefund]) {
						const options = upTo === undefined ? {} : { upTo: { position: upTo } }
						const answer = yield* watch(Queries.run(query, params as never, options))
						const reference = yield* Queries.run(query, params as never, { ...options, explain: true })
						expect(plain(answer.value), query.name).toEqual(plain(reference.value))
					}
				expect(ran.length).toBeGreaterThan(0)
				expect(limitsOf(ran).maxParams).toBeLessThanOrEqual(100)
			}).pipe(Effect.provide(sqliteStore(shop, { maxBoundParameters: 100 }))),
		30_000
	)

	it.effect("#683: on Node a one-event append runs the statements it runs today", () =>
		Effect.gen(function* () {
			const store = yield* EventStore

			/** The statements an append ran: their count, the last one, and the counter's reads and writes. */
			const shape = (ran: ReadonlyArray<Ran>) => ({
				statements: ran.length,
				lastInsertsEvents: /^\s*INSERT\s+OR\s+IGNORE\s+INTO\s+"?events"?\s/i.test(ran.at(-1)?.sql ?? ""),
				counterReads: ran.filter((r) => /^\s*SELECT\b[\s\S]*\bevents_schema_meta\b/i.test(r.sql)).length,
				counterWrites: ran.filter((r) => /^\s*INSERT\b[\s\S]*\bevents_schema_meta\b/i.test(r.sql)).length,
			})

			const noParent: Array<Ran> = []
			const { ids } = yield* spiedInto(noParent)(
				store.append(
					DraftEventChain.make(parcels).add("parcel", {
						tag: "ParcelRegistered",
						payload: { ref: "P-1" },
						backlinks: {},
					})
				)
			)
			expect(shape(noParent)).toEqual({ statements: 4, lastInsertsEvents: true, counterReads: 1, counterWrites: 1 })

			const oneParent: Array<Ran> = []
			yield* spiedInto(oneParent)(
				store.append(
					DraftEventChain.make(parcels).add({
						tag: "ParcelScanned",
						payload: { scan: 1 },
						backlinks: { parcel: ids.parcel },
					})
				)
			)
			expect(shape(oneParent)).toEqual({ statements: 5, lastInsertsEvents: true, counterReads: 1, counterWrites: 1 })

			const context = yield* store.captureContext({ scans })
			const withContext: Array<Ran> = []
			yield* spiedInto(withContext)(
				store.append(
					DraftEventChain.make(parcels).add({ tag: "ParcelRegistered", payload: { ref: "P-2" }, backlinks: {} }),
					{ validatedAgainst: context }
				)
			)
			expect(shape(withContext)).toEqual({ statements: 5, lastInsertsEvents: true, counterReads: 1, counterWrites: 1 })
		}).pipe(Effect.provide(sqliteStore(parcels)))
	)

	it.effect(
		"#683: on Node a read by tag and a read by id still use their indexes",
		() =>
			Effect.gen(function* () {
				const store = yield* EventStore
				const sql = yield* SqlClient.SqlClient
				let chain = DraftEventChain.make(tagged)
				for (let n = 0; n < 1_000; n++)
					chain = chain.add({ tag: fiveTags[n % 5]!, payload: { n }, backlinks: {} } as never)
				const { all } = yield* store.append(chain)
				expect(all).toHaveLength(1_000)
				const fiveAs = all.filter((_, n) => n % 5 === 0).slice(0, 5) as Array<never>

				const reads: Record<string, Effect.Effect<unknown, unknown>> = {
					"count by one tag": store.count(Filter.tag(tagged, "A")),
					"count by three tags": store.count(Filter.tag(tagged, "A", "B", "C")),
					"read by five ids": Stream.runCollect(store.query(Filter.tag(tagged, "A").only(...fiveAs))),
				}
				const statements: Record<string, Ran> = {}
				for (const [name, read] of Object.entries(reads)) {
					const ran: Array<Ran> = []
					yield* spiedInto(ran)(read)
					const selects = selectsFromEvents(ran)
					expect(selects, name).toHaveLength(1)
					statements[name] = selects[0]!
				}

				/** Each step of the plan over the events table, by name. */
				const stepsOverEvents = Effect.gen(function* () {
					const steps: Record<string, ReadonlyArray<string>> = {}
					for (const [name, { sql: text, params }] of Object.entries(statements)) {
						const plan = yield* sql.unsafe<{ readonly detail: string }>(
							`EXPLAIN QUERY PLAN ${text}`,
							params as ReadonlyArray<never>
						)
						steps[name] = plan.map((row) => row.detail).filter((detail) => /\bevents\b/.test(detail))
					}
					return steps
				})

				for (const analyzed of [false, true]) {
					if (analyzed) yield* sql.unsafe("ANALYZE")
					const steps = yield* stepsOverEvents
					for (const [name, details] of Object.entries(steps)) {
						const label = `${name}, ${analyzed ? "after" : "before"} ANALYZE: ${details.join(" | ")}`
						expect(details.length, label).toBeGreaterThan(0)
						for (const detail of details) {
							expect(detail, label).toMatch(/\bINDEX\b/)
							expect(detail, label).not.toMatch(/^SCAN\b/)
						}
					}
				}
			}).pipe(Effect.provide(sqliteStore(tagged))),
		30_000
	)
})

// Beside the criteria (#687's review): G1 pins one-event appends only, so a chunking change must not add statements
// to a longer append on Node either.
describe("#683: a longer append on Node", () => {
	it.effect("a 20-event append runs 4 statements, and 5 against a context, as today", () =>
		Effect.gen(function* () {
			const store = yield* EventStore
			const without: Array<Ran> = []
			const plain20 = yield* spiedInto(without)(store.append(scansFrom(0, 20)))
			expect(plain20.appended).toHaveLength(20)
			expect(without).toHaveLength(4)

			const context = yield* store.captureContext({ scans })
			const withContext: Array<Ran> = []
			const checked20 = yield* spiedInto(withContext)(
				store.append(scansFrom(100, 20), { validatedAgainst: context })
			)
			expect(checked20.appended).toHaveLength(20)
			expect(withContext).toHaveLength(5)
			expect(/^\s*INSERT\s+OR\s+IGNORE\s+INTO\s+"?events"?\s/i.test(withContext.at(-1)!.sql)).toBe(true)
			// Node's statements keep their own placeholders: nothing is read from a JSON array.
			expect(withContext.some((r) => r.sql.includes("json_extract(?1"))).toBe(false)
		}).pipe(Effect.provide(sqliteStore(parcels)))
	)
})

// Beside the criteria (#693's review): the fitted statement leaves quoted text as it is.
describe("#683: fitStatement", () => {
	it("reads each ? and IN list from one JSON array, and leaves ? inside quotes alone", () => {
		const fitted = fitStatement(
			{
				sql: `SELECT '?', "a?b" FROM t WHERE x = ? AND note = 'IN (?, ?)' AND y IN (?, ?) AND z = 'it''s ?'`,
				params: [1, "a", "b"],
			},
			2
		)
		expect(fitted.sql).toBe(
			`SELECT '?', "a?b" FROM t WHERE x = json_extract(?1, '$[0]') AND note = 'IN (?, ?)' AND y IN (SELECT value FROM json_each(?1, '$[1]')) AND z = 'it''s ?'`
		)
		expect(fitted.params).toEqual([JSON.stringify([1, ["a", "b"]])])
	})

	it("returns a statement within the limit as it is", () => {
		const statement = { sql: "SELECT ? WHERE x IN (?, ?)", params: [1, 2, 3] }
		expect(fitStatement(statement, 3)).toBe(statement)
	})
})
