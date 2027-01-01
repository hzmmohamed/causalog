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
import { Effect, Layer, Option, Schedule } from "effect"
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

describePg("#202 materialisation policies on Postgres", () => {
	it.live.fails(
		"#202: an alwaysWarm query answers from its warm table, as the reference",
		() =>
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient
				const table = "events_materialize_warm"
				const schema = "zz_projtest_materialize_warm"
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
							// @ts-expect-error Materialize.layer arrives with the warm layer's public entry (T45)
							const materialized = Causalog.Materialize.layer(model, { schema })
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

	it.live.fails(
		"#202: warmOnActivity starts on the first read and stops when idle",
		() =>
			Effect.gen(function* () {
				const table = "events_materialize_activity"
				const schema = "zz_projtest_materialize_activity"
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
				// @ts-expect-error Materialize.layer arrives with the warm layer's public entry (T45)
				const materialized = Causalog.Materialize.layer(model, { schema })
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

describePg("#512 the warm layer on Postgres", () => {
	it.live.fails(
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
							// @ts-expect-error #512: not built yet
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

	it.live.fails(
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
				// @ts-expect-error #512: not built yet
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
