/**
 * #202 (Q07, first half): materialisation policies on Postgres. `Materialize.layer(model, { schema })` (Q07-3) runs
 * the warm projector of the model's `alwaysWarm` and `warmOnActivity` queries under the projector runtime, in
 * `schema`, and provides `WarmFolds`, so `Queries.run` answers from the warm tables. An `alwaysWarm` query answers
 * from its table as the reference does; a `warmOnActivity` one (Q07-4) starts on its first read and stops when idle.
 * Runs with `GES_PG_URL` set.
 *
 * The answers given from a warm table are counted by a `WarmFolds` that wraps the layer's.
 *
 * #512 (T45c) takes #202's two tests over under its own number: the layer is `Warm.layer(model, { schema })` from
 * `@causalog/projection-postgres`. Its implementation retires the two `#202: ` tests.
 */
import { expect, it } from "@effect/vitest"
import { SqlClient } from "effect/sql"
import { Effect, Layer, Logger, Option, Schedule } from "effect"
import * as fc from "fast-check"

import { describePg, pgLayer } from "../../../postgres/src/test/postgresFixtures.js"
import { Postgres } from "../../../postgres/src/index.js"
import * as Causalog from "../../../causalog/src/index.js"
import { DraftEventChain } from "../../../causalog/src/DraftEventChain.js"
import { EventStore } from "../../../causalog/src/EventStore.js"
import { decodePosition } from "../../../causalog/src/Position.js"
import * as Queries from "../../../causalog/src/Queries.js"
import { queryKit } from "../../../causalog/src/Query.js"
import { WarmFolds } from "../../../causalog/src/WarmFolds.js"
import { quoteIdent } from "../../../projection/src/SqlText.js"
import * as ProjectionPostgres from "../index.js"
import * as Lease from "../Lease.js"
import { leaseKey } from "../ProjectionLocks.js"
import { plain, queries as fixtureQueries, shop } from "./WarmFixture.js"
import { History } from "../../../testing/src/laws/index.js"

import type { Context, Duration } from "effect"
import type { Position } from "../../../causalog/src/Position.js"
import type { AnyQuery } from "../../../causalog/src/QueryRegistry.js"

const SEED = 20261222
const HISTORIES = 20

const connection = pgLayer({ maxConnections: 8, applicationName: "materialize-it" })

/** The shop fixture's queries `Warm.pg.test.ts` answers end to end. */
const shopQueries = fixtureQueries.filter((q) =>
	["Items", "Sales", "SalesByItem", "OpenByItem", "KeptByStore", "AllItems", "KeptMin", "KeptFirst"].includes(q.name)
)

const { Query } = queryKit(shop)

/** A `WarmFolds` over the one `inner` provides, counting by query name the answers it gives (`Some`). */
const counting = (counts: Map<string, number>) =>
	Layer.effect(
		WarmFolds,
		Effect.gen(function* () {
			const inner = yield* WarmFolds
			return {
				read: (query: AnyQuery, params: unknown, frontier: Position) =>
					inner.read(query, params, frontier).pipe(
						Effect.tap((answer) =>
							Effect.sync(() => {
								if (Option.isSome(answer)) counts.set(query.name, (counts.get(query.name) ?? 0) + 1)
							})
						)
					),
			}
		})
	)

/** A scratch schema, dropped first if a run before left it. */
const scratch = (schema: string) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		sql
			.unsafe(`DROP SCHEMA IF EXISTS ${quoteIdent(schema)} CASCADE`)
			.pipe(Effect.andThen(sql.unsafe(`CREATE SCHEMA ${quoteIdent(schema)}`)))
	)

/** Every row of `schema`'s `projection_checkpoints` (none when the table is not there): the warm projectors'. */
const checkpoints = (schema: string) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient
		const [table] = yield* sql.unsafe<{ readonly present: boolean }>(`SELECT to_regclass($1) IS NOT NULL AS present`, [
			`${quoteIdent(schema)}.projection_checkpoints`,
		]).withoutTransform
		if (table?.present !== true) return []
		const rows = yield* sql.unsafe<{ readonly id: string; readonly n: string | number }>(
			`SELECT projection_id AS id, last_sequence_number AS n FROM ${quoteIdent(schema)}.projection_checkpoints`
		).withoutTransform
		return rows.map((r) => ({ id: r.id, n: Number(r.n) }))
	})

/** The store's head, as a sequence number. */
const headOf = (store: Context.Context<EventStore>) =>
	Effect.provide(
		Effect.flatMap(EventStore, (s) => s.captureContext({})).pipe(
			Effect.map(({ at }) => Option.getOrThrow(decodePosition(at)).seq)
		),
		store
	)

/** Waits until every checkpoint row of `schema` (at least one) is `seq`; fails after `within`. */
const checkpointReaches = (schema: string, seq: number, within: Duration.Input) =>
	checkpoints(schema).pipe(
		Effect.flatMap((rows) =>
			rows.length > 0 && rows.every((r) => r.n === seq)
				? Effect.void
				: Effect.fail(`checkpoints ${JSON.stringify(rows)}, not yet at ${seq}`)
		),
		Effect.retry({ while: () => true, schedule: Schedule.spaced("50 millis") }),
		Effect.timeoutOrElse({ duration: within, orElse: () => Effect.fail(`no checkpoint reached ${seq} in time`) })
	)

/** The parameter values a query is asked at: `{}`, or every store. */
const paramsFor = (query: AnyQuery, stores: ReadonlyArray<string>): ReadonlyArray<Readonly<Record<string, string>>> =>
	Object.keys((query.params as { readonly fields?: object }).fields ?? {}).length === 0
		? [{}]
		: stores.map((store) => ({ store }))

describePg("#512 the warm layer on Postgres", () => {
	it.live(
		"#512: an alwaysWarm query answers from its warm table, as the reference",
		() =>
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient
				const table = "events_materialize_warm_512"
				const schema = "zz_projtest_materialize_warm_512"
				const store = yield* Layer.build(Postgres.layer(shop, { tableName: table }))
				const warmQueries: ReadonlyArray<AnyQuery> = shopQueries.map((q) => Query.make(q.name, { description: q.description, params: q.params, sources: q.sources as never, fold: () => q.fold as never, bound: q.bound!, materialize: Causalog.Materialize.alwaysWarm() }) as unknown as AnyQuery)
				const model = Causalog.Model.make("Shop", { events: shop, commands: [], queries: warmQueries })
				const histories = fc.sample(History.accepted(shop, { maxEvents: 30, maxRootsPerTag: 2, sharing: 0.7 }).arbitrary, {
					numRuns: HISTORIES,
					seed: SEED,
				})
				let compared = 0
				for (const [i, plan] of histories.entries()) {
					yield* sql.unsafe(`DELETE FROM ${quoteIdent(table)}`)
					yield* Effect.provide(History.append(History.realise(shop, plan)), store)
					yield* scratch(schema)
					const counts = new Map<string, number>()
					yield* Effect.scoped(
						Effect.gen(function* () {
							const materialized = ProjectionPostgres.Warm.layer(model, { schema })
							const warm = yield* Layer.build(Layer.provide(counting(counts), materialized)).pipe(Effect.provide(store))
							const head = yield* headOf(store)
							yield* checkpointReaches(schema, head, "10 seconds")
							const stores = (yield* sql.unsafe<{ id: string }>(`SELECT id FROM ${quoteIdent(table)} WHERE tag = 'StoreOpened'`)).map((r) => r.id)
							for (const query of warmQueries)
								for (const params of paramsFor(query, stores)) {
									const label = `history ${i}: ${query.name}(${JSON.stringify(params)})`
									const reference = yield* Queries.run(query as never, params as never, { explain: true }).pipe(Effect.provide(store))
									const answer = yield* Queries.run(query as never, params as never).pipe(Effect.provide(warm), Effect.provide(store))
									expect(answer.position, label).toEqual(reference.position)
									expect(plain(answer.value), label).toEqual(plain(reference.value))
									compared++
								}
							for (const query of warmQueries)
								if (paramsFor(query, stores).length > 0)
									expect(counts.get(query.name) ?? 0, `history ${i}: warm answers of ${query.name}`).toBeGreaterThanOrEqual(1)
						})
					)
				}
				expect(compared).toBeGreaterThan(HISTORIES)
				yield* sql.unsafe(`DROP SCHEMA IF EXISTS ${quoteIdent(schema)} CASCADE`)
			}).pipe(Effect.scoped, Effect.provide(connection)),
		30_000
	)

	it.live(
		"#512: warmOnActivity starts on the first read and stops when idle",
		() =>
			Effect.gen(function* () {
				const table = "events_materialize_activity_512"
				const schema = "zz_projtest_materialize_activity_512"
				const store = yield* Layer.build(Postgres.layer(shop, { tableName: table }))
				yield* scratch(schema)
				const items = shopQueries.find((q) => q.name === "AllItems")!
				const query: AnyQuery = Query.make("AllItems", { description: items.description, params: {}, sources: items.sources as never, fold: () => items.fold as never, materialize: Causalog.Materialize.warmOnActivity({ idle: "300 millis" }) }) as unknown as AnyQuery
				const model = Causalog.Model.make("Shop", { events: shop, commands: [], queries: [query] })
				/** A store and two of its items: 3 events, one chain. */
				const append = (name: string) =>
					Effect.provide(
						Effect.flatMap(EventStore, (s) =>
							s.append(
								DraftEventChain.make(shop)
									.add("store", { tag: "StoreOpened", payload: { name }, backlinks: {} })
									.add("first", (ctx) => ({ tag: "ItemListed", payload: { sku: `${name}-1`, price: 10, featured: true }, backlinks: { store: ctx.refs.store } }))
									.add("second", (ctx) => ({ tag: "ItemListed", payload: { sku: `${name}-2`, price: 20, featured: false }, backlinks: { store: ctx.refs.store } }))
							)
						),
						store
					)
				yield* append("north")

				const counts = new Map<string, number>()
				const materialized = ProjectionPostgres.Warm.layer(model, { schema })
				const warm = yield* Layer.build(Layer.provide(counting(counts), materialized)).pipe(Effect.provide(store))
				const read = Queries.run(query as never, {} as never).pipe(Effect.provide(warm), Effect.provide(store))
				const reference = Queries.run(query as never, {} as never, { explain: true }).pipe(Effect.provide(store))

				// Before any read: no checkpoint row.
				yield* Effect.sleep("1 second")
				expect(yield* checkpoints(schema)).toEqual([])

				// The first read starts it: the checkpoint reaches the head, and the second read is a warm answer.
				const first = yield* read
				expect(plain(first.value)).toEqual(plain((yield* reference).value))
				const head = yield* headOf(store)
				yield* checkpointReaches(schema, head, "10 seconds")
				const warmBefore = counts.get("AllItems") ?? 0
				const second = yield* read
				expect(counts.get("AllItems") ?? 0).toBe(warmBefore + 1)
				expect(plain(second.value)).toEqual(plain((yield* reference).value))

				// Idle for 1 second (no read): stopped, so 3 more events leave the checkpoint where it was.
				yield* Effect.sleep("1 second")
				yield* append("south")
				const newHead = yield* headOf(store)
				expect(newHead).toBe(head + 3)
				yield* Effect.sleep("2 seconds")
				const stopped = yield* checkpoints(schema)
				expect(stopped.length).toBeGreaterThan(0)
				for (const row of stopped) expect(row.n).toBe(head)

				// A read then answers as the reference, and the checkpoint reaches the new head.
				const third = yield* read
				expect(plain(third.value)).toEqual(plain((yield* reference).value))
				yield* checkpointReaches(schema, newHead, "10 seconds")
				yield* SqlClient.SqlClient.pipe(Effect.flatMap((sql) => sql.unsafe(`DROP SCHEMA IF EXISTS ${quoteIdent(schema)} CASCADE`)))
			}).pipe(Effect.scoped, Effect.provide(connection)),
		30_000
	)
})

// ============================================================================
// The warm layer beyond its criteria: deployments, mixed policies, a run that ends
// ============================================================================

const kit = queryKit(shop)

/** A query over every item, with `fold` and `materialize`. */
const overItems = (name: string, fold: (f: never) => unknown, materialize?: Causalog.Materialize.Policy): AnyQuery =>
	kit.Query.make(name, {
		description: `${name} over every item.`,
		params: {},
		sources: () => kit.Filter.tag("ItemListed"),
		fold: fold as never,
		bound: { events: 1000 },
		...(materialize === undefined ? {} : { materialize }),
	}) as unknown as AnyQuery

/** The id of the projector that keeps `query`'s tables. */
const projectorIdOf = (query: AnyQuery) => {
	const analysis = ProjectionPostgres.Warm.analyse(query)
	if (analysis._tag !== "Warmable") throw new Error(`${query.name} is not warmable`)
	return `warm_${analysis.plan.table}`
}

/** Waits until the checkpoint of each of `ids` is `seq`; fails after `within`. */
const checkpointsReach = (schema: string, ids: ReadonlyArray<string>, seq: number, within: Duration.Input) =>
	checkpoints(schema).pipe(
		Effect.flatMap((rows) =>
			ids.every((id) => rows.some((r) => r.id === id && r.n === seq))
				? Effect.void
				: Effect.fail(`checkpoints ${JSON.stringify(rows)}, not yet at ${seq} for ${ids.join(", ")}`)
		),
		Effect.retry({ while: () => true, schedule: Schedule.spaced("50 millis") }),
		Effect.timeoutOrElse({ duration: within, orElse: () => checkpoints(schema).pipe(Effect.flatMap((rows) => Effect.fail(`not at ${seq} in time: ${JSON.stringify(rows)}`))) })
	)

/** A store opened with `n` items: 1 + n events, one chain. */
const openStore = <S,>(store: Context.Context<S | EventStore>, name: string, n: number) =>
	Effect.provide(
		Effect.flatMap(EventStore, (s) => {
			let chain = DraftEventChain.make(shop).add("store", { tag: "StoreOpened", payload: { name }, backlinks: {} }) as never as {
				add: (k: string, f: unknown) => unknown
			}
			for (let i = 0; i < n; i++)
				chain = chain.add(`item${i}`, (ctx: { refs: { store: never } }) => ({
					tag: "ItemListed",
					payload: { sku: `${name}-${i}`, price: 10 + i, featured: i % 2 === 0 },
					backlinks: { store: ctx.refs.store },
				})) as typeof chain
			return s.append(chain as never)
		}),
		store
	)

/** Asks `query` with and without the layer, and checks the two answers are alike; returns the warm count after. */
const answersAsReference = <S,>(query: AnyQuery, warm: Context.Context<WarmFolds>, store: Context.Context<S | EventStore>) =>
	Effect.gen(function* () {
		const reference = yield* Queries.run(query as never, {} as never, { explain: true }).pipe(Effect.provide(store))
		const answer = yield* Queries.run(query as never, {} as never).pipe(Effect.provide(warm), Effect.provide(store))
		expect(answer.position, query.name).toEqual(reference.position)
		expect(plain(answer.value), query.name).toEqual(plain(reference.value))
	})

describePg("the warm layer: deployments, mixed policies, a run that ends", () => {
	it.live(
		"a query added, changed or moved to alwaysWarm in a later deployment answers as the reference",
		() =>
			Effect.gen(function* () {
				const table = "events_materialize_redeploy"
				const schema = "zz_projtest_materialize_redeploy"
				const sql = yield* SqlClient.SqlClient
				const store = yield* Layer.build(Postgres.layer(shop, { tableName: table }))
				yield* sql.unsafe(`DELETE FROM ${quoteIdent(table)}`)
				yield* scratch(schema)

				// The first deployment: a count kept always warm, the dearest price kept on activity.
				const count = overItems("ItemCount", (f: any) => f.count(), Causalog.Materialize.alwaysWarm())
				const dearest = overItems("Dearest", (f: any) => f.max("ItemListed", "payload.price"), Causalog.Materialize.warmOnActivity({ idle: "30 seconds" }))
				yield* openStore(store, "north", 4)
				yield* Effect.scoped(
					Effect.gen(function* () {
						const counts = new Map<string, number>()
						const first = Causalog.Model.make("Shop", { events: shop, commands: [], queries: [count, dearest] })
						const warm = yield* Layer.build(Layer.provide(counting(counts), ProjectionPostgres.Warm.layer(first, { schema }))).pipe(Effect.provide(store))
						yield* answersAsReference(dearest, warm, store)
						yield* checkpointsReach(schema, [projectorIdOf(count), projectorIdOf(dearest)], yield* headOf(store), "10 seconds")
					})
				)

				// Events while no layer runs, then the second deployment: the count's fold changed (a sum now), a new set
				// of skus, and the dearest price moved to alwaysWarm.
				yield* openStore(store, "south", 3)
				const head = yield* headOf(store)
				const changed = overItems("ItemCount", (f: any) => f.sum("ItemListed", "payload.price"), Causalog.Materialize.alwaysWarm())
				const added = overItems("ItemSkus", (f: any) => f.set("ItemListed", "payload.sku"), Causalog.Materialize.alwaysWarm())
				const moved = overItems("Dearest", (f: any) => f.max("ItemListed", "payload.price"), Causalog.Materialize.alwaysWarm())
				const queries = [changed, added, moved]
				const counts = new Map<string, number>()
				const second = Causalog.Model.make("Shop", { events: shop, commands: [], queries })
				const warm = yield* Layer.build(Layer.provide(counting(counts), ProjectionPostgres.Warm.layer(second, { schema }))).pipe(Effect.provide(store))
				yield* checkpointsReach(schema, queries.map(projectorIdOf), head, "10 seconds")
				for (const query of queries) yield* answersAsReference(query, warm, store)
				for (const query of queries) expect(counts.get(query.name) ?? 0, `warm answers of ${query.name}`).toBeGreaterThanOrEqual(1)
				yield* sql.unsafe(`DROP SCHEMA IF EXISTS ${quoteIdent(schema)} CASCADE`)
			}).pipe(Effect.scoped, Effect.provide(connection)),
		30_000
	)

	it.live(
		"a model mixing the policies: each warm query has its projector, the others none, and a fold with no table is named in a warning",
		() =>
			Effect.gen(function* () {
				const table = "events_materialize_mixed"
				const schema = "zz_projtest_materialize_mixed"
				const sql = yield* SqlClient.SqlClient
				const store = yield* Layer.build(Postgres.layer(shop, { tableName: table }))
				yield* sql.unsafe(`DELETE FROM ${quoteIdent(table)}`)
				yield* scratch(schema)
				yield* openStore(store, "north", 3)

				const always = overItems("ItemCount", (f: any) => f.count(), Causalog.Materialize.alwaysWarm())
				const onRead = overItems("Dearest", (f: any) => f.max("ItemListed", "payload.price"), Causalog.Materialize.warmOnActivity({ idle: "30 seconds" }))
				const lazy = overItems("LazySkus", (f: any) => f.set("ItemListed", "payload.sku"), Causalog.Materialize.lazy())
				const none = overItems("PlainSkus", (f: any) => f.set("ItemListed", "payload.sku"))
				const noTable = overItems("SkuList", (f: any) => f.list((e: { payload: { sku: string } }) => e.payload.sku), Causalog.Materialize.alwaysWarm())
				const model = Causalog.Model.make("Shop", { events: shop, commands: [], queries: [always, onRead, lazy, none, noTable] })

				const warnings: Array<string> = []
				const capture = Logger.layer(
					[
						Logger.make(({ logLevel, message }) => {
							if (logLevel === "Warn") warnings.push((Array.isArray(message) ? message : [message]).map(String).join(" "))
						}),
					],
					{ mergeWithExisting: true }
				)
				const counts = new Map<string, number>()
				const warm = yield* Layer.build(Layer.provide(counting(counts), ProjectionPostgres.Warm.layer(model, { schema }))).pipe(
					Effect.provide(store),
					Effect.provide(capture)
				)
				expect(warnings.filter((w) => w.includes("SkuList"))).toHaveLength(1)
				expect(warnings.filter((w) => /ItemCount|Dearest|LazySkus|PlainSkus/.test(w))).toEqual([])

				// Only the alwaysWarm query's projector runs before a read.
				const head = yield* headOf(store)
				yield* checkpointsReach(schema, [projectorIdOf(always)], head, "10 seconds")
				expect((yield* checkpoints(schema)).map((r) => r.id)).toEqual([projectorIdOf(always)])

				// Every query answers as the reference; the read starts the warmOnActivity one, and no other starts.
				for (const query of model.queries) yield* answersAsReference(query, warm, store)
				yield* checkpointsReach(schema, [projectorIdOf(always), projectorIdOf(onRead)], head, "10 seconds")
				expect((yield* checkpoints(schema)).map((r) => r.id).sort()).toEqual([projectorIdOf(always), projectorIdOf(onRead)].sort())

				// Both follow new events, and answer from their tables.
				yield* openStore(store, "south", 2)
				yield* checkpointsReach(schema, [projectorIdOf(always), projectorIdOf(onRead)], yield* headOf(store), "10 seconds")
				for (const query of [always, onRead]) yield* answersAsReference(query, warm, store)
				expect(counts.get("ItemCount") ?? 0).toBeGreaterThanOrEqual(1)
				expect(counts.get("Dearest") ?? 0).toBeGreaterThanOrEqual(1)
				for (const name of ["LazySkus", "PlainSkus", "SkuList"]) expect(counts.get(name) ?? 0, name).toBe(0)
				yield* sql.unsafe(`DROP SCHEMA IF EXISTS ${quoteIdent(schema)} CASCADE`)
			}).pipe(Effect.scoped, Effect.provide(connection)),
		30_000
	)

	it.live(
		"a warmOnActivity run that ends after it went live starts again on the next read",
		() =>
			Effect.gen(function* () {
				const table = "events_materialize_restart"
				const schema = "zz_projtest_materialize_restart"
				const sql = yield* SqlClient.SqlClient
				const store = yield* Layer.build(Postgres.layer(shop, { tableName: table }))
				yield* sql.unsafe(`DELETE FROM ${quoteIdent(table)}`)
				yield* scratch(schema)
				yield* openStore(store, "north", 2)

				const query = overItems("ItemCount", (f: any) => f.count(), Causalog.Materialize.warmOnActivity({ idle: "30 seconds" }))
				const model = Causalog.Model.make("Shop", { events: shop, commands: [], queries: [query] })
				const warm = yield* Layer.build(ProjectionPostgres.Warm.layer(model, { schema })).pipe(Effect.provide(store))
				const id = projectorIdOf(query)
				yield* answersAsReference(query, warm, store)
				const head = yield* headOf(store)
				yield* checkpointsReach(schema, [id], head, "10 seconds")

				// The run ends on its own: its table is gone, so the next item cannot be written.
				const analysis = ProjectionPostgres.Warm.analyse(query)
				if (analysis._tag !== "Warmable") throw new Error("not warmable")
				yield* sql.unsafe(`ALTER TABLE ${quoteIdent(schema)}.${quoteIdent(analysis.plan.table)} RENAME TO aside`)
				yield* openStore(store, "south", 1)
				const newHead = yield* headOf(store)
				yield* Effect.sleep("2 seconds")
				expect((yield* checkpoints(schema)).find((r) => r.id === id)?.n).toBe(head)

				// The table is back; a read (well within idle) starts the run again, and it reaches the new head.
				yield* sql.unsafe(`ALTER TABLE ${quoteIdent(schema)}.aside RENAME TO ${quoteIdent(analysis.plan.table)}`)
				yield* answersAsReference(query, warm, store)
				yield* checkpointsReach(schema, [id], newHead, "10 seconds")
				yield* answersAsReference(query, warm, store)
				yield* sql.unsafe(`DROP SCHEMA IF EXISTS ${quoteIdent(schema)} CASCADE`)
			}).pipe(Effect.scoped, Effect.provide(connection)),
		30_000
	)

	it.live(
		"a warmOnActivity run in standby stops when idle passes with no read",
		() =>
			Effect.gen(function* () {
				const table = "events_materialize_standby"
				const schema = "zz_projtest_materialize_standby"
				const sql = yield* SqlClient.SqlClient
				const store = yield* Layer.build(Postgres.layer(shop, { tableName: table }))
				yield* sql.unsafe(`DELETE FROM ${quoteIdent(table)}`)
				yield* scratch(schema)
				yield* openStore(store, "north", 2)

				const query = overItems("ItemCount", (f: any) => f.count(), Causalog.Materialize.warmOnActivity({ idle: "300 millis" }))
				const model = Causalog.Model.make("Shop", { events: shop, commands: [], queries: [query] })
				const id = projectorIdOf(query)

				// Another process holds the projector's lease, on a session of its own.
				const other = yield* Layer.build(Lease.sessionLayer())
				const handle = yield* Effect.flatMap(Lease.LeaseSession, (holder) => holder.tryAcquire(leaseKey(schema, id))).pipe(
					Effect.provide(other)
				)
				expect(Option.isSome(handle)).toBe(true)

				// A read starts the run here; it stands by, and nothing reads the query again.
				const warm = yield* Layer.build(ProjectionPostgres.Warm.layer(model, { schema })).pipe(Effect.provide(store))
				yield* answersAsReference(query, warm, store)
				yield* Effect.sleep("1 second")

				// The other process lets the lease go and events arrive: past the standby's next attempt, the stopped run
				// has not taken the lease, so the projector has no checkpoint.
				yield* Option.getOrThrow(handle).release
				yield* openStore(store, "south", 2)
				yield* Effect.sleep("6 seconds")
				expect((yield* checkpoints(schema)).filter((r) => r.id === id)).toEqual([])

				// A read starts it again, and it reaches the head.
				yield* answersAsReference(query, warm, store)
				yield* checkpointsReach(schema, [id], yield* headOf(store), "10 seconds")
				yield* sql.unsafe(`DROP SCHEMA IF EXISTS ${quoteIdent(schema)} CASCADE`)
			}).pipe(Effect.scoped, Effect.provide(connection)),
		30_000
	)
})
