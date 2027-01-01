/**
 * #673 (L08a): a warm query kept without a lease, and its old tables. `Warm.projectors(model, { schema })` gives
 * the projector of each `alwaysWarm` query, whose catch-up unit a drain steps (no lease: a function host can keep
 * it), with the tier of the query's freshness. `Warm.layer` on the same schema takes the tables over as they are.
 * When a query's fold changes, its old generation (projector, tables, checkpoint, setup record) stays:
 * `Warm.leftovers(model, { schema })` lists it and changes nothing, and `Warm.drop` removes it when asked. Runs with
 * `GES_PG_URL` set.
 *
 * The events are in a memory store; the warm tables are in a scratch schema of the test database.
 */
import { expect, it } from "@effect/vitest"
import { SqlClient } from "effect/sql"
import { Context, Effect, Layer, Option, Schedule, Schema as S } from "effect"
import * as Arr from "effect/Array"

import { describePg } from "../../../postgres/src/test/postgresFixtures.js"
import * as Causalog from "../../../causalog/src/index.js"
import { DraftEventChain } from "../../../causalog/src/DraftEventChain.js"
import * as Registry from "../../../causalog/src/Registry.js"
import { EventStore } from "../../../causalog/src/EventStore.js"
import { Sequenced } from "../../../causalog/src/StoreCapabilities.js"
import { sequencePosition } from "../../../causalog/src/Position.js"
import { queryKit } from "../../../causalog/src/Query.js"
import { WarmFolds } from "../../../causalog/src/WarmFolds.js"
import { ddl } from "../../../projection/src/Ddl.js"
import { Freshness } from "../../../projection/src/Freshness.js"
import { quoteIdent } from "../../../projection/src/SqlText.js"
import { Projector } from "../Builder.js"
import type { CatchUpUnit } from "../CatchUp.js"
import { raw } from "../SqlIntent.js"
import * as ProjectorTesting from "../testing.js"
import * as Warm from "../Warm.js"
import * as Declared from "../Projector.js"

import type { Duration } from "effect"
import type { AnyQuery } from "../../../causalog/src/QueryRegistry.js"

const registry = Registry.define({
	T: {
		Counted: { payload: { n: S.Int }, oneFactPer: ["n"] },
	},
})

type StoreContext = Effect.Success<ReturnType<typeof ProjectorTesting.memoryStore>>

/** Appends `Counted` from `from` to `to`, 500 to an append. */
const appendCounted = (store: StoreContext, from: number, to: number) =>
	Effect.provide(
		Effect.flatMap(EventStore, (s) =>
			Effect.forEach(
				Arr.chunksOf(Arr.range(from, to), 500),
				(ns) =>
					s.append(
						DraftEventChain.concat(
							Arr.map(ns, (n) => DraftEventChain.make(registry).add({ tag: "Counted", payload: { n }, backlinks: {} }))
						)
					),
				{ discard: true }
			)
		),
		store
	)

const headOf = (store: StoreContext) =>
	Effect.provide(
		Effect.flatMap(Sequenced, (s) => s.head.current),
		store
	)

const kit = queryKit(registry)

/** A query over every `Counted`, folded by `fold`, kept by `materialize`. */
const overCounted = (
	name: string,
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a fold of any form, as `WarmFixture.ts` does
	fold: (f: any) => any,
	materialize?: Causalog.Materialize.Policy
): AnyQuery =>
	kit.Query.make(name, {
		description: `${name} over the counted events.`,
		params: {},
		sources: () => kit.Filter.tag("Counted"),
		fold: fold as never,
		bound: { events: 10_000 },
		...(materialize === undefined ? {} : { materialize }),
	}) as unknown as AnyQuery

const count = (f: { count: () => unknown }) => f.count()
const sum = (f: { sum: (tag: string, path: string) => unknown }) => f.sum("Counted", "payload.n")

/** The warm plan of `query`, and its projector's id: `warm_` and the main table. */
const planOf = (query: AnyQuery) => {
	const analysis = Warm.analyse(query)
	if (analysis._tag !== "Warmable") throw new Error(`${query.name} is not warmable`)
	return { plan: analysis.plan, id: `warm_${analysis.plan.table}` }
}

/** The answer `query`'s stored rows in `schema` give. */
const storedAnswer = (query: AnyQuery, schema: string) =>
	Effect.map(Warm.storedRows(planOf(query).plan, schema, {}), (rows) => Warm.answerFrom(planOf(query).plan, rows))

/** The reference engine's answer of `query`. */
const referenceAnswer = (query: AnyQuery, store: StoreContext) =>
	Effect.map(Effect.provide(Causalog.Queries.run(query as never, {} as never, { explain: true }), store), (a) => a.value)

/** Steps `unit` to `head`, one step at a time; the outcomes. Fails on an outcome that is neither. */
const stepToHead = (unit: CatchUpUnit<string>, store: StoreContext, head: number) =>
	Effect.gen(function* () {
		const outcomes: Array<string> = []
		for (let i = 0; i < 1_000; i++) {
			const outcome = yield* Effect.provide(unit.step({ to: head, maxEvents: 1_000 }), store)
			outcomes.push(outcome._tag)
			if (outcome._tag === "UpToDate" || (outcome._tag === "Advanced" && outcome.to >= head)) return outcomes
			if (outcome._tag !== "Advanced") return yield* Effect.fail(`${unit.id} stepped to ${JSON.stringify(outcome)}`)
		}
		return yield* Effect.fail(`${unit.id} did not reach ${head}`)
	})

/** Each checkpoint of `schema` by projector id (none when the table is not there). */
const checkpoints = (schema: string) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient
		const [table] = yield* sql.unsafe<{ readonly present: boolean }>(`SELECT to_regclass($1) IS NOT NULL AS present`, [
			`${quoteIdent(schema)}.projection_checkpoints`,
		]).withoutTransform
		if (table?.present !== true) return {}
		const rows = yield* sql.unsafe<{ readonly id: string; readonly n: number }>(
			`SELECT projection_id AS id, last_sequence_number::float8 AS n FROM ${quoteIdent(schema)}.projection_checkpoints ORDER BY 1`
		).withoutTransform
		return Object.fromEntries(rows.map((r) => [r.id, r.n])) as Readonly<Record<string, number>>
	})

/** Each setup record of `schema` by projector id: its hash, version and model hash. */
const setups = (schema: string) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient
		const [table] = yield* sql.unsafe<{ readonly present: boolean }>(`SELECT to_regclass($1) IS NOT NULL AS present`, [
			`${quoteIdent(schema)}.projection_setup`,
		]).withoutTransform
		if (table?.present !== true) return {}
		const rows = yield* sql.unsafe<{ readonly id: string; readonly hash: string | null; readonly version: number | null; readonly model: string | null }>(
			`SELECT projection_id AS id, setup_hash AS hash, version, model_hash AS model FROM ${quoteIdent(schema)}.projection_setup ORDER BY 1`
		).withoutTransform
		return Object.fromEntries(rows.map((r) => [r.id, { hash: r.hash, version: r.version, model: r.model }]))
	})

/** The relations (tables, views) of `schema`, sorted. */
const relations = (schema: string) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		sql
			.unsafe<{ readonly name: string }>(
				`SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
				 WHERE n.nspname = $1 AND c.relkind IN ('r', 'v', 'p', 'm') ORDER BY 1`,
				[schema]
			)
			.withoutTransform.pipe(Effect.map((rows) => rows.map((r) => r.name)))
	)

/** Everything in `schema` a listing must leave as it was. */
const snapshot = (schema: string) =>
	Effect.all({ relations: relations(schema), checkpoints: checkpoints(schema), setups: setups(schema) })

/** Waits until `id`'s checkpoint in `schema` is `seq`; fails after `within`. */
const checkpointReaches = (schema: string, id: string, seq: number, within: Duration.Input) =>
	checkpoints(schema).pipe(
		Effect.flatMap((rows) => (rows[id] === seq ? Effect.void : Effect.fail(`${id} at ${rows[id]}, not yet ${seq}`))),
		Effect.retry({ while: () => true, schedule: Schedule.spaced("25 millis") }),
		Effect.timeoutOrElse({ duration: within, orElse: () => Effect.fail(`${id} did not reach ${seq} in time`) })
	)

/** An old generation of a warm query, as `Warm.leftovers` lists it: its projector's id and its tables. */
interface Leftover {
	readonly projector: string
	readonly tables: ReadonlyArray<string>
}

/** A declared projector in `schema`, one row per event: tables the application put beside the warm ones. */
const declaredIn = (schema: string) =>
	Projector.for(registry)
		.withId("declared_beside")
		.withName("Declared beside the warm tables")
		.withSchema(schema)
		.freshness(Freshness.NEAR)
		.table("declared_rows", ddl`CREATE TABLE declared_rows (event_id TEXT PRIMARY KEY, n INTEGER NOT NULL)`)
		.events(["Counted"])
		.on("Counted", (e, ctx) =>
			Effect.succeed([
				raw(ctx.sql`INSERT INTO declared_rows (event_id, n) VALUES (${e.id}, ${e.payload.n})`, { writes: ["declared_rows"] }),
			])
		)
		.build()

describePg("#673 warm queries without a lease", () => {
	it.live(
		"#673: a drain keeps a warm query without a lease",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const store = yield* ProjectorTesting.memoryStore(registry)
					yield* ProjectorTesting.withScratchSchema("warm_projectors", (schema) =>
						Effect.gen(function* () {
							const quick = overCounted("QuickCount", count, Causalog.Materialize.alwaysWarm({ freshness: "1 second" }))
							const steady = overCounted("SteadySum", sum, Causalog.Materialize.alwaysWarm())
							const queries = [
								quick,
								steady,
								overCounted("OnActivityCount", count, Causalog.Materialize.warmOnActivity()),
								overCounted("LazyCount", count, Causalog.Materialize.lazy()),
								overCounted("PlainCount", count),
								// A list keeps no warm table (DR-76): no projector, though it asks to be warm.
								overCounted("ListedNs", (f) => f.list((e: { readonly payload: { readonly n: number } }) => e.payload.n), Causalog.Materialize.alwaysWarm()),
							]
							const model = Causalog.Model.make("Counting", { events: registry, commands: [], queries })

							// One projector per alwaysWarm query with a warm table, with the tier of its freshness.
							const projectors: ReadonlyArray<{ readonly catchUp: CatchUpUnit<string> }> = Warm.projectors(model, { schema })
							const byId = new Map(projectors.map((p) => [p.catchUp.id, p.catchUp] as const))
							expect([...byId.keys()].sort()).toEqual([planOf(quick).id, planOf(steady).id].sort())
							const quickUnit = byId.get(planOf(quick).id)!
							const steadyUnit = byId.get(planOf(steady).id)!
							expect(Option.map(quickUnit.freshness, (f) => f.tier)).toEqual(Option.some("INTERACTIVE"))
							expect(Option.map(steadyUnit.freshness, (f) => f.tier)).toEqual(Option.some("NEAR"))

							// Set up and stepped to the head by its unit alone: the stored rows give the reference answer.
							yield* appendCounted(store, 1, 400)
							const head = yield* headOf(store)
							for (const unit of [quickUnit, steadyUnit]) {
								yield* Effect.provide(unit.setup, store)
								yield* stepToHead(unit, store, head)
							}
							expect(yield* storedAnswer(quick, schema)).toEqual(yield* referenceAnswer(quick, store))
							expect(yield* storedAnswer(quick, schema)).toBe(400)
							expect(yield* storedAnswer(steady, schema)).toEqual(yield* referenceAnswer(steady, store))
							expect(yield* storedAnswer(steady, schema)).toBe((400 * 401) / 2)
							const setupBefore = yield* setups(schema)

							// Warm.layer on the same schema: no replay (the checkpoints never go back), no new setup.
							yield* Effect.scoped(
								Effect.gen(function* () {
									const live = yield* Effect.provide(Layer.build(Warm.layer(model, { schema })), store)
									const seen: Array<Readonly<Record<string, number>>> = []
									for (let i = 0; i < 40; i++) {
										seen.push(yield* checkpoints(schema))
										yield* Effect.sleep("25 millis")
									}
									for (const at of seen) {
										expect(at[quickUnit.id], JSON.stringify(seen)).toBe(head)
										expect(at[steadyUnit.id], JSON.stringify(seen)).toBe(head)
									}
									const read = yield* Effect.flatMap(WarmFolds, (w) => w.read(quick, {}, sequencePosition(head))).pipe(
										Effect.provide(live)
									)
									expect(read).toEqual(Option.some(400))
								})
							)
							const setupAfter = yield* setups(schema)
							expect(setupAfter[quickUnit.id]).toEqual(setupBefore[quickUnit.id])
							expect(setupAfter[steadyUnit.id]).toEqual(setupBefore[steadyUnit.id])

							// Once the layer has closed, the units still step: no setup mismatch.
							yield* appendCounted(store, 401, 500)
							const later = yield* headOf(store)
							for (const unit of [quickUnit, steadyUnit]) {
								const outcomes = yield* stepToHead(unit, store, later)
								expect(outcomes[0], `${unit.id}: ${outcomes.join(", ")}`).toBe("Advanced")
							}
							expect(yield* storedAnswer(quick, schema)).toBe(500)
							expect(yield* storedAnswer(steady, schema)).toBe((500 * 501) / 2)
							expect(yield* checkpoints(schema)).toMatchObject({ [quickUnit.id]: later, [steadyUnit.id]: later })
						})
					)
				})
			).pipe(Effect.provide(ProjectorTesting.layer)),
		60_000
	)

	it.live(
		"#673: a warm query's old tables are listed, and dropped only when asked",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const store = yield* ProjectorTesting.memoryStore(registry)
					yield* appendCounted(store, 1, 300)
					const head = yield* headOf(store)
					yield* ProjectorTesting.withScratchSchema("warm_leftovers", (schema) =>
						// The two processes in a scope of their own: they stop before the schema is dropped.
						Effect.scoped(Effect.gen(function* () {
							// A declared projector's tables in the same schema, set up and filled.
							const declared = declaredIn(schema)
							yield* Effect.provide(declared.catchUp.setup, store)
							yield* stepToHead(declared.catchUp, store, head)
							const declaredRelations = yield* relations(schema)

							// The query kept warm by a process on the old model, which stays up.
							const before = overCounted("Kept", count, Causalog.Materialize.alwaysWarm())
							const oldModel = Causalog.Model.make("Counting", { events: registry, commands: [], queries: [before] })
							const oldProcess = yield* Effect.provide(Layer.build(Warm.layer(oldModel, { schema })), store)
							const old = planOf(before)
							yield* checkpointReaches(schema, old.id, head, "10 seconds")
							const oldGeneration = (yield* relations(schema)).filter(
								(r) => !declaredRelations.includes(r) && r.startsWith(old.plan.table)
							)
							expect(oldGeneration).toContain(old.plan.table)

							// Its fold changes: a process on the new model keeps the new generation.
							const after = overCounted("Kept", sum, Causalog.Materialize.alwaysWarm())
							const newModel = Causalog.Model.make("Counting", { events: registry, commands: [], queries: [after] })
							const renewed = planOf(after)
							expect(renewed.id).not.toBe(old.id)
							const newProcess = yield* Effect.provide(Layer.build(Warm.layer(newModel, { schema })), store)
							yield* checkpointReaches(schema, renewed.id, head, "10 seconds")
							const newGeneration = (yield* relations(schema)).filter(
								(r) => !declaredRelations.includes(r) && !oldGeneration.includes(r)
							)
							expect(newGeneration).toContain(renewed.plan.table)

							// Listing: exactly the old generation, and nothing changes.
							const listedFrom = yield* snapshot(schema)
							const listing: Effect.Effect<ReadonlyArray<Leftover>, unknown, SqlClient.SqlClient> = Warm.leftovers(newModel, { schema })
							const leftovers = yield* listing
							expect(leftovers.map((l) => l.projector)).toEqual([old.id])
							const [leftover] = leftovers
							expect(leftover!.tables).toContain(old.plan.table)
							for (const t of leftover!.tables) expect(oldGeneration, t).toContain(t)
							expect(yield* snapshot(schema)).toEqual(listedFrom)

							// Dropping it removes its tables, checkpoint and setup record; the rest of the schema stays.
							const declaredRows = yield* ProjectorTesting.rows(schema, "declared_rows")
							const dropping: Effect.Effect<unknown, unknown, SqlClient.SqlClient> = Warm.drop(leftover!, { schema })
							yield* dropping
							const dropped = yield* snapshot(schema)
							for (const r of oldGeneration) expect(dropped.relations, r).not.toContain(r)
							expect(Object.keys(dropped.checkpoints)).not.toContain(old.id)
							expect(Object.keys(dropped.setups)).not.toContain(old.id)
							for (const r of [...declaredRelations, ...newGeneration]) expect(dropped.relations, r).toContain(r)
							expect(dropped.checkpoints).toMatchObject({ [declared.id]: head, [renewed.id]: head })
							expect(dropped.setups[declared.id]).toEqual(listedFrom.setups[declared.id])
							expect(dropped.setups[renewed.id]).toEqual(listedFrom.setups[renewed.id])
							expect(yield* ProjectorTesting.rows(schema, "declared_rows")).toEqual(declaredRows)
							expect(yield* storedAnswer(after, schema)).toBe((300 * 301) / 2)

							// A second drop succeeds and does nothing.
							const droppingAgain: Effect.Effect<unknown, unknown, SqlClient.SqlClient> = Warm.drop(leftover!, { schema })
							yield* droppingAgain
							expect(yield* snapshot(schema)).toEqual(dropped)

							// The new process answers from its table; the old one still answers, as the reference.
							const fresh = yield* Effect.flatMap(WarmFolds, (w) => w.read(after, {}, sequencePosition(head))).pipe(
								Effect.provide(newProcess)
							)
							expect(fresh).toEqual(Option.some((300 * 301) / 2))
							const answered = yield* Causalog.Queries.run(before as never, {} as never).pipe(
								Effect.provide(Context.merge(store, oldProcess))
							)
							expect(answered.value).toEqual(yield* referenceAnswer(before, store))
							expect(answered.value).toBe(300)
						}))
					)
				})
			).pipe(Effect.provide(ProjectorTesting.layer)),
		60_000
	)
})

describePg("Warm.leftovers and Warm.drop beyond the criteria", () => {
	it.live(
		"a schema with nothing in it has no leftovers, and a declared projector's tables are never dropped",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const store = yield* ProjectorTesting.memoryStore(registry)
					yield* appendCounted(store, 1, 50)
					const head = yield* headOf(store)
					yield* ProjectorTesting.withScratchSchema("warm_refuse", (schema) =>
						Effect.gen(function* () {
							const model = Causalog.Model.make("Counting", { events: registry, commands: [], queries: [] })
							expect(yield* Warm.leftovers(model, { schema })).toEqual([])

							const declared = declaredIn(schema)
							yield* Effect.provide(declared.catchUp.setup, store)
							yield* stepToHead(declared.catchUp, store, head)
							const before = yield* snapshot(schema)
							expect(yield* Warm.leftovers(model, { schema })).toEqual([])

							const refused = yield* Effect.flip(Warm.drop({ projector: declared.id, tables: ["declared_rows"] }, { schema }))
							expect(refused._tag).toBe("StorageRejected")
							expect(refused.message).toContain(declared.id)
							expect(yield* snapshot(schema)).toEqual(before)
						})
					)
				})
			).pipe(Effect.provide(ProjectorTesting.layer)),
		30_000
	)

	it.live(
		"a query a declared projector answers has no warm unit, and its projector is never a leftover",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const store = yield* ProjectorTesting.memoryStore(registry)
					yield* appendCounted(store, 1, 20)
					const head = yield* headOf(store)
					yield* ProjectorTesting.withScratchSchema("warm_declared", (schema) =>
						Effect.gen(function* () {
							const declared = declaredIn(schema)
							const rowsOf = Declared.query(declared, "DeclaredRows", {
								description: "The declared rows.",
								params: {},
								read: () =>
									Effect.flatMap(SqlClient.SqlClient, (sql) =>
										sql.unsafe<{ readonly n: number }>(`SELECT n FROM ${quoteIdent(schema)}.declared_rows`).withoutTransform
									),
								materialize: Causalog.Materialize.alwaysWarm(),
							}) as unknown as AnyQuery
							const model = Causalog.Model.make("Counting", { events: registry, commands: [], queries: [rowsOf] })
							expect(Warm.projectors(model, { schema })).toEqual([])

							yield* Effect.provide(declared.catchUp.setup, store)
							yield* stepToHead(declared.catchUp, store, head)
							expect(yield* Warm.leftovers(model, { schema })).toEqual([])
							const empty = Causalog.Model.make("Counting", { events: registry, commands: [], queries: [] })
							expect(yield* Warm.leftovers(empty, { schema })).toEqual([])
						})
					)
				})
			).pipe(Effect.provide(ProjectorTesting.layer)),
		30_000
	)

	it.live(
		"a declared projector whose id starts warm_ is never listed, and never dropped",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const store = yield* ProjectorTesting.memoryStore(registry)
					yield* appendCounted(store, 1, 20)
					const head = yield* headOf(store)
					yield* ProjectorTesting.withScratchSchema("warm_lookalike", (schema) =>
						Effect.gen(function* () {
							const lookalike = Projector.for(registry)
								.withId("warm_w_orders")
								.withName("Orders, under a warm-looking id")
								.withSchema(schema)
								.freshness(Freshness.NEAR)
								.table("w_orders", ddl`CREATE TABLE w_orders (event_id TEXT PRIMARY KEY, n INTEGER NOT NULL)`)
								.events(["Counted"])
								.on("Counted", (e, ctx) =>
									Effect.succeed([
										raw(ctx.sql`INSERT INTO w_orders (event_id, n) VALUES (${e.id}, ${e.payload.n})`, { writes: ["w_orders"] }),
									])
								)
								.build()
							yield* Effect.provide(lookalike.catchUp.setup, store)
							yield* stepToHead(lookalike.catchUp, store, head)
							const before = yield* snapshot(schema)
							const empty = Causalog.Model.make("Counting", { events: registry, commands: [], queries: [] })
							expect(yield* Warm.leftovers(empty, { schema })).toEqual([])

							const refused = yield* Effect.flip(Warm.drop({ projector: "warm_w_orders", tables: ["w_orders"] }, { schema }))
							expect(refused._tag).toBe("StorageRejected")
							expect(refused.message).toContain("warm_w_orders")
							expect(yield* snapshot(schema)).toEqual(before)
							expect((yield* ProjectorTesting.rows(schema, "w_orders")).length).toBe(20)
						})
					)
				})
			).pipe(Effect.provide(ProjectorTesting.layer)),
		30_000
	)

	it.live(
		"a process still on the old model after a drop answers, and rebuilds its generation once its query is read",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const store = yield* ProjectorTesting.memoryStore(registry)
					yield* appendCounted(store, 1, 100)
					const head = yield* headOf(store)
					yield* ProjectorTesting.withScratchSchema("warm_rebuilt", (schema) =>
						Effect.scoped(
							Effect.gen(function* () {
								const before = overCounted("Rebuilt", count, Causalog.Materialize.alwaysWarm())
								const oldModel = Causalog.Model.make("Counting", { events: registry, commands: [], queries: [before] })
								const oldProcess = yield* Effect.provide(Layer.build(Warm.layer(oldModel, { schema })), store)
								const old = planOf(before)
								yield* checkpointReaches(schema, old.id, head, "10 seconds")

								const after = overCounted("Rebuilt", sum, Causalog.Materialize.alwaysWarm())
								const newModel = Causalog.Model.make("Counting", { events: registry, commands: [], queries: [after] })
								const [leftover] = yield* Warm.leftovers(newModel, { schema })
								expect(leftover!.projector).toBe(old.id)
								yield* Warm.drop(leftover!, { schema })
								expect(yield* Warm.leftovers(newModel, { schema })).toEqual([])

								// The old process goes on: more events, and reads of its query.
								yield* appendCounted(store, 101, 150)
								const later = yield* headOf(store)
								const read = Causalog.Queries.run(before as never, {} as never).pipe(
									Effect.provide(Context.merge(store, oldProcess)),
									Effect.map((a) => a.value)
								)
								expect(yield* read).toBe(150)

								// Its projector, started again by the read, rebuilds the generation and refills it.
								yield* read.pipe(
									Effect.andThen(checkpointReaches(schema, old.id, later, "250 millis")),
									Effect.retry({ while: () => true, schedule: Schedule.spaced("100 millis") }),
									Effect.timeout("15 seconds")
								)
								expect(yield* storedAnswer(before, schema)).toBe(150)
								expect((yield* Warm.leftovers(newModel, { schema })).map((l) => l.projector)).toEqual([old.id])
							})
						)
					)
				})
			).pipe(Effect.provide(ProjectorTesting.layer)),
		30_000
	)
})
