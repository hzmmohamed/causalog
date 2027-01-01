/**
 * #204 (Q09): freshness per query. A warm query's policy carries a freshness requirement
 * (`Materialize.alwaysWarm({ freshness })`, `warmOnActivity({ freshness })`, 5 seconds by default), and
 * `Warm.health(model)` reports, per warm query, its lag (the time since the oldest event past its warm table's
 * checkpoint was appended, 0 at the head), the ratio `lag / requirement` and a health: `ok` up to 1×, `late` above
 * 1×, `stale` above 3× (`docs/architecture/queries.md` §7). The gauges `causalog_query_lag_ratio{query}` and
 * `causalog_query_health{query}` (0 ok, 1 late, 2 stale) carry the same. Runs with `GES_PG_URL` set.
 *
 * A warm projector is made to lag by another connection holding an ACCESS EXCLUSIVE lock on the query's own warm
 * table (`warm_<table>`'s main table): the projector cannot write the events appended after it, so its checkpoint
 * stays where it was until the lock goes.
 */
import { expect, it } from "@effect/vitest"
import { SqlClient } from "effect/sql"
import { Clock, Context, Deferred, Duration, Effect, Layer, Metric, Option, Schedule } from "effect"

import { describePg, pgLayer } from "../../../postgres/src/test/postgresFixtures.js"
import { Postgres } from "../../../postgres/src/index.js"
import * as Causalog from "../../../causalog/src/index.js"
import { DraftEventChain } from "../../../causalog/src/DraftEventChain.js"
import { EventStore } from "../../../causalog/src/EventStore.js"
import { decodePosition } from "../../../causalog/src/Position.js"
import { queryKit } from "../../../causalog/src/Query.js"
import { WarmFolds } from "../../../causalog/src/WarmFolds.js"
import { quoteIdent } from "../../../projection/src/SqlText.js"
import * as ProjectionPostgres from "../index.js"
import { shop } from "./WarmFixture.js"

import type { Scope } from "effect"
import type { AnyQuery } from "../../../causalog/src/QueryRegistry.js"

const connection = pgLayer({ maxConnections: 8, applicationName: "query-freshness-it" })

const kit = queryKit(shop)

/** A count of every item, kept by `materialize`. */
const itemCount = (name: string, materialize?: Causalog.Materialize.Policy): AnyQuery =>
	kit.Query.make(name, {
		description: `${name}: how many items are listed.`,
		params: {},
		sources: () => kit.Filter.tag("ItemListed"),
		fold: (f) => f.count(),
		bound: { events: 1000 },
		...(materialize === undefined ? {} : { materialize }),
	}) as unknown as AnyQuery

/** A scratch schema, dropped first if a run before left it. */
const scratch = (schema: string) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		sql
			.unsafe(`DROP SCHEMA IF EXISTS ${quoteIdent(schema)} CASCADE`)
			.pipe(Effect.andThen(sql.unsafe(`CREATE SCHEMA ${quoteIdent(schema)}`)))
	)

/** The store's head, as a sequence number. */
const headOf = (store: Context.Context<EventStore>) =>
	Effect.provide(
		Effect.flatMap(EventStore, (s) => s.captureContext({})).pipe(
			Effect.map(({ at }) => Option.getOrThrow(decodePosition(at)).seq)
		),
		store
	)

/** The main warm table of `query` (named after its name and fingerprint), and its projector's id. */
const warmTableOf = (query: AnyQuery) => {
	const analysis = ProjectionPostgres.Warm.analyse(query)
	if (analysis._tag !== "Warmable") throw new Error(`${query.name} is not warmable`)
	return { table: analysis.plan.table, projector: `warm_${analysis.plan.table}` }
}

/** Waits until the checkpoint of each of `ids` in `schema` is `seq`; fails after `within`. */
const checkpointsReach = (schema: string, ids: ReadonlyArray<string>, seq: number, within: Duration.Input) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient
		const [table] = yield* sql.unsafe<{ readonly present: boolean }>(`SELECT to_regclass($1) IS NOT NULL AS present`, [
			`${quoteIdent(schema)}.projection_checkpoints`,
		]).withoutTransform
		if (table?.present !== true) return yield* Effect.fail("no checkpoint table yet")
		const rows = (
			yield* sql.unsafe<{ readonly id: string; readonly n: string | number | bigint }>(
				`SELECT projection_id AS id, last_sequence_number AS n FROM ${quoteIdent(schema)}.projection_checkpoints`
			).withoutTransform
		).map((r) => ({ id: r.id, n: Number(r.n) }))
		return ids.every((id) => rows.some((r) => r.id === id && r.n === seq))
			? undefined
			: yield* Effect.fail(`checkpoints ${JSON.stringify(rows)}, not yet at ${seq}`)
	}).pipe(
		Effect.retry({ while: () => true, schedule: Schedule.spaced("50 millis") }),
		Effect.timeoutOrElse({ duration: within, orElse: () => Effect.fail(`no checkpoint reached ${seq} in time`) })
	)

/** A store opened with `n` items: 1 + n events, one chain, one append. */
const openStore = (store: Context.Context<EventStore>, name: string, n: number) =>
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

/**
 * Takes an ACCESS EXCLUSIVE lock on each of `tables` in `schema`, on a connection of its own, and holds it until the
 * returned effect runs (or the scope closes).
 */
const lockTables = (schema: string, tables: ReadonlyArray<string>): Effect.Effect<Effect.Effect<void>, unknown, Scope.Scope> =>
	Effect.gen(function* () {
		const other = yield* Layer.build(pgLayer({ maxConnections: 1, applicationName: "query-freshness-lock" }))
		const sql = Context.get(other, SqlClient.SqlClient)
		const locked = yield* Deferred.make<void>()
		const release = yield* Deferred.make<void>()
		const names = tables.map((t) => `${quoteIdent(schema)}.${quoteIdent(t)}`).join(", ")
		yield* sql
			.withTransaction(
				sql
					.unsafe(`LOCK TABLE ${names} IN ACCESS EXCLUSIVE MODE`)
					.pipe(Effect.andThen(Deferred.succeed(locked, undefined)), Effect.andThen(Deferred.await(release)))
			)
			.pipe(Effect.forkScoped)
		yield* Deferred.await(locked)
		return Deferred.succeed(release, undefined).pipe(Effect.asVoid)
	})

/** The value of gauge `name` tagged `query`, if the registry has a series for it. */
const gauge = (name: string, query: string) =>
	Metric.snapshot.pipe(
		Effect.map((snapshots) => {
			const found = snapshots.find((s) => s.id === name && s.attributes?.["query"] === query)
			return found === undefined ? undefined : Number((found.state as { readonly value: number | bigint }).value)
		})
	)

/** One reading of a query's freshness: `Warm.health`'s entry for it and the two gauges, `at` ms after the append. */
interface Reading {
	readonly at: number
	readonly health: string | undefined
	readonly ratio: number | undefined
	readonly ratioGauge: number | undefined
	readonly healthGauge: number | undefined
	/** The ms from just before `Warm.health` to just after the gauges were read. */
	readonly span: number
}

const HEALTH_CODE: Readonly<Record<string, number>> = { ok: 0, late: 1, stale: 2 }

describePg("#204 freshness per query", () => {
	it.live(
		"#204: a lagging warm query reads late, then stale, then ok",
		() =>
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient
				const table = "events_query_freshness_lag"
				const schema = "zz_projtest_query_freshness_lag"
				const store = yield* Layer.build(Postgres.layer(shop, { tableName: table }))
				yield* sql.unsafe(`DELETE FROM ${quoteIdent(table)}`)
				yield* scratch(schema)
				yield* openStore(store, "north", 2)
				// The layer in a scope of its own: its projectors stop before the schema is dropped.
				yield* Effect.scoped(
					Effect.gen(function* () {
						const query = itemCount("LaggingItems", Causalog.Materialize.alwaysWarm({ freshness: "2 seconds" }))
						const model = Causalog.Model.make("Shop", { events: shop, commands: [], queries: [query] })
						const warm = yield* Layer.build(ProjectionPostgres.Warm.layer(model, { schema })).pipe(Effect.provide(store))
						const { table: warmTable, projector } = warmTableOf(query)
						yield* checkpointsReach(schema, [projector], yield* headOf(store), "10 seconds")

						/** `Warm.health(model)`'s entry for the query, and the two gauges read right after it. */
						const read = (start: number) =>
							Effect.gen(function* () {
								const t0 = yield* Clock.currentTimeMillis
								const report = yield* Effect.suspend((): Effect.Effect<unknown, unknown, SqlClient.SqlClient> => ProjectionPostgres.Warm.health(model).pipe(Effect.provide(warm), Effect.provide(store)))
								const entry = (report as ReadonlyArray<{ readonly query: string; readonly ratio: number; readonly health: string }>).find(
									(h) => h.query === query.name
								)
								const now = yield* Clock.currentTimeMillis
								const ratioGauge = yield* gauge("causalog_query_lag_ratio", query.name)
								const healthGauge = yield* gauge("causalog_query_health", query.name)
								const t1 = yield* Clock.currentTimeMillis
								return {
									at: now - start,
									health: entry?.health,
									ratio: entry?.ratio,
									ratioGauge,
									healthGauge,
									span: t1 - t0,
								} satisfies Reading
							})

						// The lock, then 3 events: the projector cannot write them, so the query lags from the append on.
						const release = yield* lockTables(schema, [warmTable])
						const start = yield* Clock.currentTimeMillis
						yield* openStore(store, "south", 2)
						const readings: Array<Reading> = []
						while (readings.length === 0 || readings[readings.length - 1]!.at < 7_750) {
							readings.push(yield* read(start))
							yield* Effect.sleep("250 millis")
						}

						// The lock goes: the projector catches up, and the query is ok again, at the head, within 5 seconds.
						yield* release
						const released = yield* Clock.currentTimeMillis
						const head = yield* headOf(store)
						let back = yield* read(start)
						while (!(back.health === "ok" && back.ratio === 0 && back.ratioGauge === 0 && back.healthGauge === 0) && back.at - (released - start) < 5_000) {
							yield* Effect.sleep("250 millis")
							back = yield* read(start)
						}
						yield* checkpointsReach(schema, [projector], head, "1 second")
						const label = JSON.stringify(readings)

						// Before 2 seconds: ok, the ratio at most 1, in the report and the gauges alike.
						const early = readings.filter((r) => r.at < 2_000)
						expect(early.length, label).toBeGreaterThan(0)
						for (const r of early) {
							expect(r.health, label).toBe("ok")
							expect(r.ratio!, label).toBeLessThanOrEqual(1)
							expect(r.ratioGauge!, label).toBeLessThanOrEqual(1)
							expect(r.healthGauge, label).toBe(0)
						}
						// Between 2.5 and 5.5 seconds, some read is late (above 1, at most 3), and some gauge reads 1.
						const middle = readings.filter((r) => r.at >= 2_500 && r.at <= 5_500)
						expect(middle.some((r) => r.health === "late" && r.ratio! > 1 && r.ratio! <= 3), label).toBe(true)
						expect(middle.some((r) => r.healthGauge === 1), label).toBe(true)
						// After 7 seconds, some read is stale (above 3), and some gauge reads 2.
						const late = readings.filter((r) => r.at > 7_000)
						expect(late.some((r) => r.health === "stale" && r.ratio! > 3), label).toBe(true)
						expect(late.some((r) => r.healthGauge === 2), label).toBe(true)
						// At every read, the ratio gauge carries the report's ratio: they differ by no more than the lag can grow
						// between the two (the read's span over the 2-second requirement). The health gauge is the code of that
						// ratio's health.
						for (const r of readings) {
							expect(r.ratioGauge, label).toBeDefined()
							expect(Math.abs(r.ratioGauge! - r.ratio!), label).toBeLessThanOrEqual(r.span / 2_000 + 1e-9)
							expect(r.healthGauge, label).toBe(r.ratioGauge! > 3 ? 2 : r.ratioGauge! > 1 ? 1 : 0)
							expect(HEALTH_CODE[r.health!], label).toBe(r.ratio! > 3 ? 2 : r.ratio! > 1 ? 1 : 0)
						}
						// Back at the head: ok, ratio 0, the gauges 0 and 0, within 5 seconds of the release.
						expect(back, JSON.stringify(back)).toMatchObject({ health: "ok", ratio: 0, ratioGauge: 0, healthGauge: 0 })
						expect(back.at - (released - start)).toBeLessThanOrEqual(5_000)
					})
				)
				yield* sql.unsafe(`DROP SCHEMA IF EXISTS ${quoteIdent(schema)} CASCADE`)
			}).pipe(Effect.scoped, Effect.provide(connection)),
		30_000
	)

	it.live(
		"#204: the requirement is the query's, and a policy without one gets the default",
		() =>
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient
				const table = "events_query_freshness_default"
				const schema = "zz_projtest_query_freshness_default"
				const store = yield* Layer.build(Postgres.layer(shop, { tableName: table }))
				yield* sql.unsafe(`DELETE FROM ${quoteIdent(table)}`)
				yield* scratch(schema)
				yield* openStore(store, "north", 2)
				// The layer in a scope of its own: its projectors stop before the schema is dropped.
				yield* Effect.scoped(
					Effect.gen(function* () {
						const strict = itemCount("StrictItems", Causalog.Materialize.alwaysWarm({ freshness: "1 second" }))
						const relaxed = itemCount("DefaultItems", Causalog.Materialize.alwaysWarm())
						const lazy = itemCount("LazyItems", Causalog.Materialize.lazy())
						const none = itemCount("PlainItems")
						const model = Causalog.Model.make("Shop", { events: shop, commands: [], queries: [strict, relaxed, lazy, none] })
						const warm = yield* Layer.build(ProjectionPostgres.Warm.layer(model, { schema })).pipe(Effect.provide(store))
						const tables = [warmTableOf(strict), warmTableOf(relaxed)]
						yield* checkpointsReach(schema, tables.map((t) => t.projector), yield* headOf(store), "10 seconds")

						// One lock on both warm tables, then 3 events; a read 3 seconds after the append.
						const release = yield* lockTables(schema, tables.map((t) => t.table))
						const start = yield* Clock.currentTimeMillis
						yield* openStore(store, "south", 2)
						yield* Effect.sleep(`${Math.max(0, start + 3_000 - (yield* Clock.currentTimeMillis))} millis`)
						const report = yield* Effect.suspend((): Effect.Effect<unknown, unknown, SqlClient.SqlClient> => ProjectionPostgres.Warm.health(model).pipe(Effect.provide(warm), Effect.provide(store)))
						const entries = report as ReadonlyArray<{ readonly query: string; readonly ratio: number; readonly health: string }>
						const label = JSON.stringify(entries)
						yield* release

						// 3 seconds against 1 second: late or stale. Against the default, 5 seconds: ok.
						const strictEntry = entries.find((h) => h.query === "StrictItems")
						const relaxedEntry = entries.find((h) => h.query === "DefaultItems")
						expect(["late", "stale"], label).toContain(strictEntry?.health)
						expect(strictEntry!.ratio, label).toBeGreaterThan(1)
						expect(relaxedEntry?.health, label).toBe("ok")
						expect(relaxedEntry!.ratio, label).toBeLessThanOrEqual(1)
						// Only the warm queries report: the lazy query and the one with no policy are not in the list, and have no
						// gauge series.
						expect(entries.map((h) => h.query).sort(), label).toEqual(["DefaultItems", "StrictItems"])
						for (const name of ["LazyItems", "PlainItems"]) {
							expect(yield* gauge("causalog_query_lag_ratio", name), name).toBeUndefined()
							expect(yield* gauge("causalog_query_health", name), name).toBeUndefined()
						}
					})
				)
				yield* sql.unsafe(`DROP SCHEMA IF EXISTS ${quoteIdent(schema)} CASCADE`)
			}).pipe(Effect.scoped, Effect.provide(connection)),
		30_000
	)

	it.live(
		"a warmOnActivity query reports its lag only while its projector is kept",
		() =>
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient
				const table = "events_query_freshness_activity"
				const schema = "zz_projtest_query_freshness_activity"
				const store = yield* Layer.build(Postgres.layer(shop, { tableName: table }))
				yield* sql.unsafe(`DELETE FROM ${quoteIdent(table)}`)
				yield* scratch(schema)
				yield* openStore(store, "north", 2)
				yield* Effect.scoped(
					Effect.gen(function* () {
						const query = itemCount("ActiveItems", Causalog.Materialize.warmOnActivity({ freshness: "1 second" }))
						const other = itemCount("OtherItems", Causalog.Materialize.alwaysWarm())
						const model = Causalog.Model.make("Shop", { events: shop, commands: [], queries: [query, other] })
						const warm = yield* Layer.build(ProjectionPostgres.Warm.layer(model, { schema })).pipe(Effect.provide(store))
						const health = (of: Causalog.Model.Model) =>
							ProjectionPostgres.Warm.health(of).pipe(Effect.provide(warm), Effect.provide(store))

						// Never read: its projector is stopped and its table empty, and it reads ok, at 0, with its requirement.
						yield* Effect.sleep("1500 millis")
						const before = (yield* health(model)).find((h) => h.query === "ActiveItems")
						expect(before).toMatchObject({ health: "ok", ratio: 0 })
						expect(Duration.toMillis(before!.lag)).toBe(0)
						expect(Duration.toMillis(before!.requirement)).toBe(1_000)
						expect(yield* gauge("causalog_query_lag_ratio", "ActiveItems")).toBe(0)

						// The default requirement is 5 seconds; a model of one query reads only that one.
						const onlyOther = Causalog.Model.make("Shop", { events: shop, commands: [], queries: [other] })
						const others = yield* health(onlyOther)
						expect(others.map((h) => h.query)).toEqual(["OtherItems"])
						expect(Duration.toMillis(others[0]!.requirement)).toBe(5_000)

						// A read starts its projector: it catches up, then lags behind a lock like any warm query.
						const at = yield* Effect.provide(
							Effect.flatMap(EventStore, (s) => s.captureContext({})).pipe(Effect.map((c) => c.at)),
							store
						)
						yield* Context.get(warm, WarmFolds).read(query, {}, at).pipe(Effect.provide(connection), Effect.orDie)
						const { table: warmTable, projector } = warmTableOf(query)
						yield* checkpointsReach(schema, [projector], yield* headOf(store), "10 seconds")
						const release = yield* lockTables(schema, [warmTable])
						yield* openStore(store, "south", 1)
						yield* Effect.sleep("2500 millis")
						const behind = (yield* health(model)).find((h) => h.query === "ActiveItems")
						yield* release
						expect(behind?.health, JSON.stringify(behind)).toBe("late")
						expect(behind!.ratio).toBeGreaterThan(1)
						expect(yield* gauge("causalog_query_health", "ActiveItems")).toBe(1)
					})
				)
				yield* sql.unsafe(`DROP SCHEMA IF EXISTS ${quoteIdent(schema)} CASCADE`)
			}).pipe(Effect.scoped, Effect.provide(connection)),
		30_000
	)
})
