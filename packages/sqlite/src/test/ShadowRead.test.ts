/**
 * #461 (Q07b): the shadow read and the hand-written accelerator, on SQLite. Under `Queries.shadow()`, `run`
 * answers by its engine (the reducers' SQL, or a query's own accelerator) and by the reference fold, and dies with
 * `ShadowReadDiffered` when the two differ. Without the shadow, `run` trusts its engine and reads once.
 *
 * The shop is `reducerContract.ts`'s registry: two stores with items listed in them.
 */
import { describe, expect, it } from "@effect/vitest"
import { SqliteClient } from "@effect/sql-sqlite-node"
import { Cause, DateTime, Effect, Exit, Layer, Option, Result } from "effect"
import * as SqlClient from "effect/sql/SqlClient"

import { Sqlite } from "../index.js"
import * as Causalog from "../../../causalog/src/index.js"
import { DraftEventChain } from "../../../causalog/src/DraftEventChain.js"
import { EventStore, EventStoreReader } from "../../../causalog/src/EventStore.js"
import { Memory } from "../../../causalog/src/memory.js"
import * as Model from "../../../causalog/src/Model.js"
import { decodePosition } from "../../../causalog/src/Position.js"
import * as Queries from "../../../causalog/src/Queries.js"
import { ReducerSql } from "../../../causalog/src/ReducerSql.js"
import { WarmFolds } from "../../../causalog/src/WarmFolds.js"
import { shop } from "../../../testing/src/conformance/reducerContract.js"

import type { Position } from "../../../causalog/src/Position.js"
import type { ReducerRow, ReducerStatement } from "../../../causalog/src/ReducerSql.js"

const { Query, Filter, Id } = Model.kit(shop)

const T0 = 1_700_000_000_000
const at = (ms: number) => DateTime.makeUnsafe(T0 + ms)

/** North lists three items (prices 5, 7 and 7), south one (price 2). */
const seed = Effect.gen(function* () {
	const store = yield* EventStore
	const { ids } = yield* store.append(
		DraftEventChain.make(shop)
			.add("north", { tag: "StoreOpened", payload: { name: "North" }, backlinks: {}, occurredAt: at(0) })
			.add("south", { tag: "StoreOpened", payload: { name: "South" }, backlinks: {}, occurredAt: at(0) })
			.add("mug", (c) => ({
				tag: "ItemListed",
				payload: { sku: "b-mug", price: 5, label: "Mug", featured: true },
				backlinks: { store: c.refs.north },
				occurredAt: at(100),
			}))
			.add("smile", (c) => ({
				tag: "ItemListed",
				payload: { sku: "a-smile", price: 7, featured: false },
				backlinks: { store: c.refs.north },
				occurredAt: at(300),
			}))
			.add("half", (c) => ({
				tag: "ItemListed",
				payload: { sku: "a-half", price: 7, label: "Half", featured: false },
				backlinks: { store: c.refs.north },
				occurredAt: at(200),
			}))
			.add("cup", (c) => ({
				tag: "ItemListed",
				payload: { sku: "c-cup", price: 2, featured: false },
				backlinks: { store: c.refs.south },
				occurredAt: at(100),
			}))
	)
	return ids
})

/** A fresh in-memory SQLite store of the shop, its client in context (an accelerator reads it). */
const sqliteStore = () =>
	Sqlite.layer(shop).pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })), Layer.fresh)

/** A reducer query: how many items a store lists. */
const ItemsCounted = Query.make("ItemsCounted", {
	description: "How many items a store lists.",
	params: { store: Id("StoreOpened") },
	sources: ({ store }) => Filter.tag("ItemListed").tracesTo(store, { via: "store" }),
	fold: (f) => f.count(),
})

/** A reducer query: the skus a store lists. */
const SkusListed = Query.make("SkusListed", {
	description: "The skus a store lists.",
	params: { store: Id("StoreOpened") },
	sources: ({ store }) => Filter.tag("ItemListed").tracesTo(store, { via: "store" }),
	fold: (f) => f.set("ItemListed", "payload.sku"),
})

/**
 * A `ReducerSql` over the store's that plants a difference in every answer: a count one higher, a set without the
 * first element of its answer.
 */
const plantingSql = Layer.effect(
	ReducerSql,
	Effect.map(ReducerSql, (inner) => ({
		...inner,
		answer: (statement: ReducerStatement, ...rest: Parameters<typeof inner.answer> extends [unknown, ...infer R] ? R : never) =>
			Effect.map(inner.answer(statement, ...rest), (rows) => rows.map((row) => planted(statement, row))),
	}))
) as unknown as Layer.Layer<never>

const planted = (statement: ReducerStatement, row: ReducerRow): ReducerRow => {
	const out: Record<string, unknown> = { ...row }
	for (const column of statement.columns) {
		const value = row[column.name]
		if (column.op === "count") out[column.name] = Number(value) + 1
		// The answer's set is in code-point order (these skus are ASCII): drop the element it starts with.
		if (column.op === "set" && typeof value === "string")
			out[column.name] = JSON.stringify((JSON.parse(value) as Array<string>).sort().slice(1))
	}
	return out
}

/** The store's reader, counting its `query` reads. */
const countingReads = (reads: { n: number }) =>
	Layer.effect(
		EventStoreReader,
		Effect.map(EventStoreReader, (inner) => ({
			...inner,
			query: ((...args: Parameters<typeof inner.query>) => {
				reads.n++
				return inner.query(...args)
			}) as typeof inner.query,
		}))
	)

/** What an accelerator is given (`Accelerate.sql`'s `ctx`), as far as these accelerators read it. */
interface AcceleratorContext {
	readonly dialect: string
	readonly table: string
	readonly params: unknown
	readonly upTo: Position
	readonly upToSequence: number
}

const sequenceOf = (position: Position): number => Option.getOrThrow(decodePosition(position)).seq

/** A store's items as `{ sku, price }` rows, in `(occurredAt, id)` order, as of `ctx.upTo`: one SQL statement. */
const itemRowsSql = (ctx: AcceleratorContext, calls: { n: number }) =>
	Effect.gen(function* () {
		calls.n++
		expect(ctx.dialect).toBe("sqlite")
		const sql = yield* SqlClient.SqlClient
		const rows = yield* sql.unsafe<{ readonly sku: string; readonly price: number }>(
			`SELECT json_extract(payload, '$.sku') AS sku, json_extract(payload, '$.price') AS price FROM ${ctx.table}
			 WHERE tag = 'ItemListed' AND json_extract(backlinks, '$.store') = ? AND sequence_number <= ?
			 ORDER BY occurred_at, id`,
			[(ctx.params as { readonly store: string }).store, sequenceOf(ctx.upTo)]
		)
		return rows.map(({ sku, price }) => ({ sku, price }))
	}).pipe(Effect.orDie)

/** A store's total price as of `ctx.upTo`: one SQL statement. */
const totalPriceSql = (ctx: AcceleratorContext, calls: { n: number }) =>
	Effect.gen(function* () {
		calls.n++
		expect(ctx.dialect).toBe("sqlite")
		// The frontier's sequence number, given as a number: no decoding of `upTo`.
		expect(ctx.upToSequence).toBe(sequenceOf(ctx.upTo))
		const sql = yield* SqlClient.SqlClient
		const [row] = yield* sql.unsafe<{ readonly total: number }>(
			`SELECT coalesce(sum(json_extract(payload, '$.price')), 0) AS total FROM ${ctx.table}
			 WHERE tag = 'ItemListed' AND json_extract(backlinks, '$.store') = ? AND sequence_number <= ?`,
			[(ctx.params as { readonly store: string }).store, ctx.upToSequence]
		)
		return Number(row!.total)
	}).pipe(Effect.orDie)

/** The defect `effect` died with, and whether its Cause has a failure. */
const defectOf = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
	Effect.map(Effect.exit(effect), (exit) => {
		expect(Exit.isFailure(exit)).toBe(true)
		if (!Exit.isFailure(exit)) return { failed: false, defect: undefined as unknown }
		const defect = Cause.findDefect(exit.cause)
		return { failed: Cause.hasFails(exit.cause), defect: Result.isSuccess(defect) ? defect.success : undefined }
	})

describe("#461: the shadow read and the accelerator (SQLite)", () => {
	it.effect("#461: a planted difference in the reducer SQL is a defect naming the query and both answers", () =>
		Effect.gen(function* () {
			const ids = yield* seed
			const params = { store: ids.north }
			const shadow: Layer.Layer<never> = Queries.shadow()
			const underShadow = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
				effect.pipe(Effect.provide(plantingSql), Effect.provide(shadow))

			const counted = yield* defectOf(underShadow(Queries.run(ItemsCounted, params)))
			expect(counted.failed).toBe(false)
			expect(counted.defect).toBeInstanceOf(Causalog.ShadowReadDiffered)
			expect(counted.defect).toMatchObject({ query: "ItemsCounted", engine: "sql", answer: 4, reference: 3 })

			const skus = yield* defectOf(underShadow(Queries.run(SkusListed, params)))
			expect(skus.failed).toBe(false)
			expect(skus.defect).toBeInstanceOf(Causalog.ShadowReadDiffered)
			expect(skus.defect).toMatchObject({ query: "SkusListed", engine: "sql" })
			const { answer, reference } = skus.defect as { readonly answer: unknown; readonly reference: unknown }
			expect(reference).toEqual(["a-half", "a-smile", "b-mug"])
			expect(answer).toEqual(["a-smile", "b-mug"])
		}).pipe(Effect.provide(sqliteStore()))
	)

	it.effect("#461: without the shadow, run trusts the reducer SQL", () =>
		Effect.gen(function* () {
			const ids = yield* seed
			const reads = { n: 0 }
			const exit = yield* Effect.exit(
				Queries.run(ItemsCounted, { store: ids.north }).pipe(Effect.provide(plantingSql), Effect.provide(countingReads(reads)))
			)
			expect(Exit.isSuccess(exit)).toBe(true)
			if (Exit.isSuccess(exit)) expect(exit.value.value).toBe(4)
			// Production never reads twice: the SQL answered, the store's events were not read.
			expect(reads.n).toBe(0)
		}).pipe(Effect.provide(sqliteStore()))
	)

	it.effect("#461: a query's own accelerator answers without the reference", () =>
		Effect.gen(function* () {
			const calls = { n: 0 }
			const ItemRows = Query.make("ItemRows", { accelerate: Causalog.Accelerate.sql((ctx) => itemRowsSql(ctx, calls)),
				description: "A store's items, in order.",
				params: { store: Id("StoreOpened") },
				sources: ({ store }) => Filter.tag("ItemListed").tracesTo(store, { via: "store" }),
				fold: (f) => f.list((item) => ({ sku: item.payload.sku, price: item.payload.price })),
			})
			const TotalPrice = Query.make("TotalPrice", { accelerate: Causalog.Accelerate.sql((ctx) => totalPriceSql(ctx, calls)),
				description: "What a store's items cost together.",
				params: { store: Id("StoreOpened") },
				sources: ({ store }) => Filter.tag("ItemListed").tracesTo(store, { via: "store" }),
				fold: (f) => f.reduce(0, (total: number, item) => total + item.payload.price),
			})
			const expected = {
				ItemRows: {
					north: [
						{ sku: "b-mug", price: 5 },
						{ sku: "a-half", price: 7 },
						{ sku: "a-smile", price: 7 },
					],
					south: [{ sku: "c-cup", price: 2 }],
				},
				TotalPrice: { north: 19, south: 2 },
			} as const

			// SQLite: the accelerator answers, once per run, and the store's events are not read.
			yield* Effect.gen(function* () {
				const ids = yield* seed
				for (const query of [ItemRows, TotalPrice])
					for (const store of ["north", "south"] as const) {
						const reads = { n: 0 }
						calls.n = 0
						const answer = yield* Queries.run(query, { store: ids[store] }).pipe(Effect.provide(countingReads(reads)))
						expect(calls.n, `${query.name}(${store})`).toBe(1)
						expect(reads.n, `${query.name}(${store})`).toBe(0)
						const explained = yield* Queries.run(query, { store: ids[store] }, { explain: true })
						expect(answer.value).toEqual(explained.value)
						expect(answer.value).toEqual(expected[query.name as keyof typeof expected][store])
					}
			}).pipe(Effect.provide(sqliteStore()))

			// Memory has no SQL: the reference fold answers, the accelerator is never called.
			yield* Effect.gen(function* () {
				const ids = yield* seed
				calls.n = 0
				for (const query of [ItemRows, TotalPrice])
					for (const store of ["north", "south"] as const) {
						const answer = yield* Queries.run(query, { store: ids[store] })
						expect(answer.value).toEqual(expected[query.name as keyof typeof expected][store])
					}
				expect(calls.n).toBe(0)
			}).pipe(Effect.provide(Layer.fresh(Memory.layer(shop))))
		})
	)

	it.effect("#461: a planted difference in an accelerator is a defect naming the query and both answers", () =>
		Effect.gen(function* () {
			const ids = yield* seed
			const calls = { n: 0 }
			const ItemRows = Query.make("ItemRows", { accelerate: Causalog.Accelerate.sql((ctx) => Effect.map(itemRowsSql(ctx, calls), (rows) => [...rows].reverse())),
				description: "A store's items, in order.",
				params: { store: Id("StoreOpened") },
				sources: ({ store }) => Filter.tag("ItemListed").tracesTo(store, { via: "store" }),
				fold: (f) => f.list((item) => ({ sku: item.payload.sku, price: item.payload.price })),
			})
			const TotalPrice = Query.make("TotalPrice", { accelerate: Causalog.Accelerate.sql(() => Effect.succeed(0)),
				description: "What a store's items cost together.",
				params: { store: Id("StoreOpened") },
				sources: ({ store }) => Filter.tag("ItemListed").tracesTo(store, { via: "store" }),
				fold: (f) => f.reduce(0, (total: number, item) => total + item.payload.price),
			})
			const shadow: Layer.Layer<never> = Queries.shadow()

			const rows = yield* defectOf(Queries.run(ItemRows, { store: ids.north }).pipe(Effect.provide(shadow)))
			expect(rows.failed).toBe(false)
			expect(rows.defect).toBeInstanceOf(Causalog.ShadowReadDiffered)
			expect(rows.defect).toMatchObject({ query: "ItemRows", engine: "accelerator" })
			const listed = rows.defect as { readonly answer: unknown; readonly reference: unknown }
			const inOrder = [
				{ sku: "b-mug", price: 5 },
				{ sku: "a-half", price: 7 },
				{ sku: "a-smile", price: 7 },
			]
			expect(listed.reference).toEqual(inOrder)
			expect(listed.answer).toEqual([...inOrder].reverse())

			const total = yield* defectOf(Queries.run(TotalPrice, { store: ids.north }).pipe(Effect.provide(shadow)))
			expect(total.failed).toBe(false)
			expect(total.defect).toBeInstanceOf(Causalog.ShadowReadDiffered)
			expect(total.defect).toMatchObject({ query: "TotalPrice", engine: "accelerator", answer: 0, reference: 19 })
		}).pipe(Effect.provide(sqliteStore()))
	)
})

/** A fold cache of one slot, whatever the key: a second run of another parameter advances the first's entry. */
const oneSlotCache = () => {
	let slot: Option.Option<Queries.FoldCacheEntry> = Option.none()
	const shape: Queries.FoldCacheShape = {
		get: () => Effect.sync(() => slot),
		set: (_key, entry) => Effect.sync(() => void (slot = Option.some(entry))),
		delete: () => Effect.sync(() => void (slot = Option.none())),
		clear: Effect.sync(() => void (slot = Option.none())),
	}
	return Layer.succeed(Queries.FoldCache, shape)
}

/** A warm table that answers `answer` for every query at every frontier. */
const warmAnswering = (answer: (params: unknown) => unknown) =>
	Layer.succeed(WarmFolds, { read: (_query, params) => Effect.succeed(Option.some(answer(params))) })

/** The list query of C3, with an accelerator that counts its calls (or fails, when told). */
const itemRows = (accelerate: Causalog.Accelerate.Accelerator<ReadonlyArray<{ readonly sku: string; readonly price: number }>>) =>
	Query.make("ItemRows", {
		description: "A store's items, in order.",
		params: { store: Id("StoreOpened") },
		sources: ({ store }) => Filter.tag("ItemListed").tracesTo(store, { via: "store" }),
		fold: (f) => f.list((item) => ({ sku: item.payload.sku, price: item.payload.price })),
		accelerate,
	})

const northRows = [
	{ sku: "b-mug", price: 5 },
	{ sku: "a-half", price: 7 },
	{ sku: "a-smile", price: 7 },
]

describe("#461: the shadow read over every engine, and the accelerator's edges (SQLite)", () => {
	it.effect("under the shadow, a fold cache that answers right passes, and one that answers wrong dies naming foldCache", () =>
		Effect.gen(function* () {
			const ids = yield* seed
			const shadow = Queries.shadow()
			// A fold cache keyed right: a miss, then an advance, both agreeing with the reference.
			yield* Effect.gen(function* () {
				for (const store of ["north", "north", "south"] as const) {
					const answer = yield* Queries.run(SkusListed, { store: ids[store] })
					expect(answer.value).toEqual(store === "north" ? ["a-half", "a-smile", "b-mug"] : ["c-cup"])
				}
			}).pipe(Effect.provide(shadow), Effect.provide(Queries.FoldCache.layerMemory()))

			// A fold cache of one slot: south's run advances north's entry and answers north's skus.
			const wrong = yield* Effect.gen(function* () {
				yield* Queries.run(SkusListed, { store: ids.north })
				return yield* defectOf(Queries.run(SkusListed, { store: ids.south }))
			}).pipe(Effect.provide(shadow), Effect.provide(oneSlotCache()))
			expect(wrong.failed).toBe(false)
			expect(wrong.defect).toBeInstanceOf(Causalog.ShadowReadDiffered)
			expect(wrong.defect).toMatchObject({
				query: "SkusListed",
				engine: "foldCache",
				answer: ["a-half", "a-smile", "b-mug"],
				reference: ["c-cup"],
			})
		}).pipe(Effect.provide(sqliteStore()))
	)

	it.effect("under the shadow, a warm table that answers right passes, and one that answers wrong dies naming warm", () =>
		Effect.gen(function* () {
			const ids = yield* seed
			const shadow = Queries.shadow()
			const counted = { [ids.north]: 3, [ids.south]: 1 } as Record<string, number>
			const right = yield* Queries.run(ItemsCounted, { store: ids.north }).pipe(
				Effect.provide(shadow),
				Effect.provide(warmAnswering((params) => counted[(params as { readonly store: string }).store]))
			)
			expect(right.value).toBe(3)

			const wrong = yield* defectOf(
				Queries.run(ItemsCounted, { store: ids.north }).pipe(Effect.provide(shadow), Effect.provide(warmAnswering(() => 9)))
			)
			expect(wrong.failed).toBe(false)
			expect(wrong.defect).toBeInstanceOf(Causalog.ShadowReadDiffered)
			expect(wrong.defect).toMatchObject({ query: "ItemsCounted", engine: "warm", answer: 9, reference: 3 })
		}).pipe(Effect.provide(sqliteStore()))
	)

	it("Query.make throws on an accelerator for a reducer fold, and takes one for list and reduce", () => {
		const accelerate = Causalog.Accelerate.sql(() => Effect.succeed(0))
		const reducer = (fold: "count" | "set") => () =>
			Query.make("Reduced", {
				description: "A reducer with an accelerator.",
				params: { store: Id("StoreOpened") },
				sources: ({ store }) => Filter.tag("ItemListed").tracesTo(store, { via: "store" }),
				fold: (f) => (fold === "count" ? f.count() : f.set("ItemListed", "payload.sku")) as never,
				accelerate: accelerate as never,
			})
		expect(reducer("count")).toThrow(/only a list or reduce fold takes an accelerator/)
		expect(reducer("set")).toThrow(/only a list or reduce fold takes an accelerator/)
		expect(itemRows(Causalog.Accelerate.sql(() => Effect.succeed([]))).accelerate).toBeDefined()
		const total = Query.make("TotalPrice", {
			description: "What a store's items cost together.",
			params: { store: Id("StoreOpened") },
			sources: ({ store }) => Filter.tag("ItemListed").tracesTo(store, { via: "store" }),
			fold: (f) => f.reduce(0, (sum: number, item) => sum + item.payload.price),
			accelerate,
		})
		expect(total.accelerate).toBe(accelerate)
	})

	it.effect("a ReducerSql without dialect, table or client answers an accelerated query by the reference fold", () =>
		Effect.gen(function* () {
			const ids = yield* seed
			const calls = { n: 0 }
			const reads = { n: 0 }
			const ItemRows = itemRows(Causalog.Accelerate.sql((ctx) => itemRowsSql(ctx, calls)))
			// A wrapper built from `answer` alone, as some stores' wrappers are.
			const answerOnly = Layer.effect(
				ReducerSql,
				Effect.map(ReducerSql, (inner) => ({ answer: inner.answer }))
			) as unknown as Layer.Layer<never>
			const answer = yield* Queries.run(ItemRows, { store: ids.north }).pipe(
				Effect.provide(answerOnly),
				Effect.provide(countingReads(reads))
			)
			expect(answer.value).toEqual(northRows)
			expect(calls.n).toBe(0)
			expect(reads.n).toBe(1)
		}).pipe(Effect.provide(sqliteStore()))
	)

	it.effect("an accelerator that fails makes the run die, not fail", () =>
		Effect.gen(function* () {
			const ids = yield* seed
			const ItemRows = itemRows(Causalog.Accelerate.sql(() => Effect.fail("the statement broke")))
			const failed = yield* defectOf(Queries.run(ItemRows, { store: ids.north }))
			expect(failed.failed).toBe(false)
			expect(failed.defect).toBe("the statement broke")
		}).pipe(Effect.provide(sqliteStore()))
	)
})
