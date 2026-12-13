/**
 * Reducers kept warm on Postgres (QL03b, `reducers.md` §5). Runs with
 * `GES_PG_URL` set (compose.yaml's Postgres 16 and 17).
 *
 * - Every reducer form of the core's `WarmFixture.ts` (one projector holding
 *   them all) over 100 generated histories: the intents of every event,
 *   emitted in any arrival order (children before parents, refunds dated
 *   before their sales) and any batching, some events delivered twice, give
 *   tables whose answer equals the reference engine's and `ModelTable`'s.
 * - End to end, on a Postgres event store in a throwaway database: the warm
 *   projector run by the projector runtime (small batches, caught up between
 *   chains), and `Queries.run` answering from the warm tables (`WarmFolds`),
 *   by SQL (`ReducerSql`), by the reference engine and through a fold cache,
 *   all equal, for the fixture's queries and the company's four reducer
 *   queries, over generated histories (V01's generator).
 * - A changed spec is a new table, replayed from the start; a frontier the
 *   warm table is not at falls back.
 */
import { randomBytes } from "node:crypto"
import { afterAll, beforeAll, expect, it } from "@effect/vitest"
import { SqlClient } from "effect/sql"
import { Effect, HashMap, Layer, Option } from "effect"
import * as fc from "fast-check"

import { describePg, pgLayer } from "../postgresFixtures.js"
import { Postgres } from "../../index.js"
import { combine } from "../../../../graph-eventstore/src/projector/Combine.js"
import type { BatchItem } from "../../../../graph-eventstore/src/projector/Combine.js"
import * as Declaration from "../../../../graph-eventstore/src/projector/Declaration.js"
import * as Emit from "../../../../graph-eventstore/src/projector/Emit.js"
import { appliedLogName } from "../../../../graph-eventstore/src/projector/statements/Delta.js"
import * as ModelTable from "../../../../graph-eventstore/src/projector/internal/ModelTable.js"
import * as Runtime from "../../../../graph-eventstore/src/projector/Runtime.js"
import { install } from "../../../../graph-eventstore/src/projector/Setup.js"
import { quoteIdent } from "../../../../graph-eventstore/src/projector/SqlText.js"
import * as Tombstone from "../../../../graph-eventstore/src/projector/Tombstone.js"
import * as Warm from "../../../../graph-eventstore/src/projector/Warm.js"
import * as ProjectorTesting from "../../../../graph-eventstore/src/projector/testing.js"
import { EventStore } from "../../../../graph-eventstore/src/EventStore.js"
import { FoldCache } from "../../../../graph-eventstore/src/FoldCache.js"
import * as Queries from "../../../../graph-eventstore/src/Queries.js"
import { queryKit } from "../../../../graph-eventstore/src/Query.js"
import { sequencePosition } from "../../../../graph-eventstore/src/Position.js"
import { WarmFolds } from "../../../../graph-eventstore/src/WarmFolds.js"
import type { AnyQuery } from "../../../../graph-eventstore/src/QueryRegistry.js"
import type { SealedEventRegistry } from "../../../../graph-eventstore/src/EventRegistry.js"
import type { StoredEvent } from "../../../../graph-eventstore/src/Event.js"
import {
	arrivals,
	batchesOf,
	intentsFor,
	outcome,
	paramsOf,
	plain,
	queries as fixtureQueries,
	reference,
	shop,
} from "../../../../graph-eventstore/src/test/projector/WarmFixture.js"
import { History } from "../../../../graph-eventstore-testing/src/laws/index.js"
import { company, queries as companyQueries } from "../../../../../examples/company/src/Company.js"

const RUNS = 100
const SEED = 20261213

// ============================================================================
// Any arrival order, emitted directly
// ============================================================================

const inSchema = <A, E, R>(schema: string, body: Effect.Effect<A, E, R>) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		sql.withTransaction(sql.unsafe(`SET LOCAL search_path TO "${schema}", public`).pipe(Effect.andThen(body)))
	)

describePg("reducers kept warm: the tables, in any arrival order (QL03b)", () => {
	it.effect(
		`every reducer form answers from its tables as the reference and ModelTable (${RUNS} histories)`,
		() =>
			ProjectorTesting.withScratchSchema("warm_emit", (schema) =>
				Effect.gen(function* () {
					const warm = Warm.projector({ id: "warm", schema, registry: shop, queries: fixtureQueries })
					expect(warm.notWarmable).toEqual([])
					expect(warm.plans.length).toBe(fixtureQueries.length)
					const declaration = yield* Declaration.declare(warm.spec.declaration)
					const tables = HashMap.fromIterable(declaration.tables.map((t) => [t.name, t] as const))
					yield* inSchema(schema, install(schema, declaration))
					const relations = declaration.tables.flatMap((t) =>
						[Tombstone.relationOf(t), ...(t.deltas?.undo === true ? [appliedLogName(t.name)] : [])].map((r) => `${quoteIdent(schema)}.${quoteIdent(r)}`)
					)
					// Both emitters' kinds of table are held: tombstoned (no deltas) and plain (deltas).
					expect(declaration.tables.some((t) => t.tombstones)).toBe(true)
					expect(declaration.tables.some((t) => !t.tombstones)).toBe(true)
					const sql = yield* SqlClient.SqlClient
					let compared = 0
					for (const { events, order, cuts, again } of fc.sample(arrivals, { numRuns: RUNS, seed: SEED })) {
						yield* sql.unsafe(`TRUNCATE ${relations.join(", ")}`)
						const batches = [...batchesOf(order, cuts), again]
						let model = ModelTable.empty
						for (const batch of batches) {
							const items: ReadonlyArray<BatchItem> = batch.flatMap((e) => warm.plans.flatMap((p) => intentsFor(p, events, e)))
							const combined = combine(items)
							model = ModelTable.applyBatch(model, combined)
							yield* inSchema(
								schema,
								Effect.forEach(
									combined,
									(segment) => (segment._tag === "Data" ? Emit.emit(tables, segment.tables, { projector: "warm-test" }) : Effect.void),
									{ discard: true }
								)
							)
						}
						for (const plan of warm.plans)
							for (const params of paramsOf(plan.query, events)) {
								const expected = outcome(() => reference(plan.query, events, params))
								const stored = yield* Warm.storedRows(plan, schema, params)
								expect(outcome(() => Warm.answerFrom(plan, stored)), `${plan.query.name}(${JSON.stringify(params)})`).toEqual(expected)
								expect(outcome(() => Warm.answerFrom(plan, Warm.modelRows(plan, model, params)))).toEqual(expected)
								compared++
							}
					}
					expect(compared).toBeGreaterThan(RUNS * fixtureQueries.length)
				})
			).pipe(Effect.provide(ProjectorTesting.layer)),
		600_000
	)
})

// ============================================================================
// End to end: a Postgres store, the runtime, and Queries.run
// ============================================================================

const database = `zz_warm_${randomBytes(4).toString("hex")}`

const admin = (statement: string) =>
	Effect.runPromise(
		Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(statement)).pipe(
			Effect.provide(pgLayer({ maxConnections: 1, applicationName: "warm-it:admin" })),
			Effect.asVoid
		)
	)

const connection = pgLayer({ database, maxConnections: 8, applicationName: "warm-it" })

/** The parameter values a query is asked at: every event of the parameter's tag (and none). */
const paramValues = (
	query: AnyQuery,
	events: ReadonlyArray<StoredEvent<SealedEventRegistry, string>>
): ReadonlyArray<Readonly<Record<string, string>>> => {
	const fields = (query.params as { readonly fields?: Readonly<Record<string, unknown>> }).fields ?? {}
	const names = Object.keys(fields)
	if (names.length === 0) return [{}]
	const [name] = names as [string]
	const tag = companyParams[query.name] ?? "StoreOpened"
	return events.filter((e) => e.tag === tag).map((e) => ({ [name]: e.id }))
}

/** The tag of each company query's one parameter. */
const companyParams: Readonly<Record<string, string>> = {
	CurrentAssignment: "PackageRegistered",
	CasesAboutScan: "PackageScanned",
	CasesByDepot: "DepotOpened",
	CaseResolution: "CaseOpened",
}

/**
 * Appends each generated history to a store emptied first, chain by chain,
 * catching the warm projector up after some chains (its batch size small), and
 * answers every query at every parameter value four ways.
 */
const endToEnd = (
	name: string,
	registry: SealedEventRegistry,
	queries: ReadonlyArray<AnyQuery>,
	histories: number
) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient
		const table = `events_${name}`
		const storeLayer = Postgres.layer(registry, { tableName: table, live: false, migrate: true })
		const store = yield* Layer.build(storeLayer)
		const schema = `zz_projtest_warm_${name}`
		yield* sql.unsafe(`DROP SCHEMA IF EXISTS ${quoteIdent(schema)} CASCADE`)
		yield* sql.unsafe(`CREATE SCHEMA ${quoteIdent(schema)}`)
		const plans = fc.sample(History.accepted(registry as never, { maxEvents: 30, maxRootsPerTag: 2, sharing: 0.7 }).arbitrary, {
			numRuns: histories,
			seed: SEED,
		})
		const cuts = fc.sample(fc.record({ batch: fc.integer({ min: 1, max: 4 }), catchUp: fc.array(fc.boolean(), { minLength: 40, maxLength: 40 }) }), {
			numRuns: histories,
			seed: SEED + 1,
		})
		let warmAnswers = 0
		for (const [i, plan] of plans.entries()) {
			const warm = Warm.projector({ id: `warm_${name}`, schema, registry, queries, batchSize: cuts[i]!.batch })
			expect(warm.notWarmable).toEqual([])
			const projector = Runtime.make(warm.spec)
			const run = Effect.provide(projector.runUntilCaughtUp, store)
			yield* sql.unsafe(`DELETE FROM ${quoteIdent(table)}`)
			// Empty the warm tables and replay from 0 (the first run creates them).
			yield* run
			const declaration = yield* Declaration.declare(warm.spec.declaration)
			yield* sql.unsafe(
				`TRUNCATE ${declaration.tables
					.flatMap((t) => [Tombstone.relationOf(t), ...(t.deltas?.undo === true ? [appliedLogName(t.name)] : [])])
					.map((r) => `${quoteIdent(schema)}.${quoteIdent(r)}`)
					.join(", ")}`
			)
			yield* sql.unsafe(`UPDATE ${quoteIdent(schema)}.projection_checkpoints SET last_sequence_number = 0 WHERE projection_id = $1`, [warm.spec.id])
			// Chain by chain, the projector catching up after some of them.
			const chains = History.realise(registry as never, plan)
			for (const [j, chain] of chains.entries()) {
				yield* Effect.provide(History.append([chain]), store)
				if (cuts[i]!.catchUp[j % 40] === true) yield* run
			}
			yield* run
			const all = yield* Effect.provide(
				Effect.flatMap(EventStore, (s) =>
					sql.unsafe<{ id: string }>(`SELECT id FROM ${quoteIdent(table)}`).pipe(
						Effect.flatMap((rows) => Effect.forEach(rows, (r) => s.getById(r.id)))
					)
				),
				store
			)
			const reads = Warm.reads(warm)
			for (const query of queries)
				for (const params of paramValues(query, all as never)) {
					const label = `history ${i}: ${query.name}(${JSON.stringify(params)})`
					const ask = (layer: Layer.Layer<never> | undefined, explain = false) =>
						Queries.run(query as never, params as never, explain ? { explain: true } : undefined).pipe(
							Effect.map((a) => ({ value: plain(a.value), frontier: a.frontier })),
							(e) => (layer === undefined ? e : Effect.provide(e, layer)),
							Effect.provide(store)
						)
					const referenceAnswer = yield* ask(undefined, true)
					const sqlAnswer = yield* ask(undefined)
					const cachedAnswer = yield* ask(FoldCache.memory() as never)
					const warmRead = yield* Effect.provide(
						Effect.flatMap(WarmFolds, (w) => w.read(query, params, referenceAnswer.frontier)),
						reads
					)
					expect(Option.isSome(warmRead), label).toBe(true)
					warmAnswers++
					const warmAnswer = yield* ask(reads as never)
					expect(sqlAnswer.value, label).toEqual(referenceAnswer.value)
					expect(cachedAnswer.value, label).toEqual(referenceAnswer.value)
					expect(warmAnswer.value, label).toEqual(referenceAnswer.value)
					expect(plain(Option.getOrThrow(warmRead)), label).toEqual(referenceAnswer.value)
				}
		}
		yield* sql.unsafe(`DROP SCHEMA IF EXISTS ${quoteIdent(schema)} CASCADE`)
		return warmAnswers
	}).pipe(Effect.scoped)

describePg("reducers kept warm: end to end on a Postgres store (QL03b)", () => {
	beforeAll(() => admin(`CREATE DATABASE ${database}`), 120_000)
	afterAll(() => admin(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`), 120_000)

	it.effect(
		"the fixture's reducer queries: warm, SQL, reference and fold cache answer alike",
		() =>
			Effect.gen(function* () {
				const n = yield* endToEnd(
					"shop",
					shop,
					fixtureQueries.filter((q) => ["Items", "Sales", "SalesByItem", "OpenByItem", "KeptByStore", "AllItems", "KeptMin", "KeptFirst"].includes(q.name)),
					RUNS
				)
				expect(n).toBeGreaterThan(RUNS)
			}).pipe(Effect.provide(connection)),
		900_000
	)

	it.effect(
		"the company's four reducer queries: warm, SQL, reference and fold cache answer alike",
		() =>
			Effect.gen(function* () {
				const reducerQueries = (companyQueries as unknown as ReadonlyArray<AnyQuery>).filter((q) => q.name in companyParams)
				expect(reducerQueries.map((q) => q.name).sort()).toEqual(Object.keys(companyParams).sort())
				const n = yield* endToEnd("company", company as unknown as SealedEventRegistry, reducerQueries, RUNS)
				expect(n).toBeGreaterThan(RUNS)
			}).pipe(Effect.provide(connection)),
		900_000
	)

	it.effect("a changed spec is a new table, replayed from the start; a frontier the table is not at falls back", () =>
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient
			const table = "events_spec"
			const store = yield* Layer.build(Postgres.layer(shop, { tableName: table, live: false, migrate: true }))
			const schema = "zz_projtest_warm_spec"
			yield* sql.unsafe(`DROP SCHEMA IF EXISTS ${quoteIdent(schema)} CASCADE`)
			yield* sql.unsafe(`CREATE SCHEMA ${quoteIdent(schema)}`)
			const { Query, Filter, Id } = queryKit(shop)
			const make = (dearest: boolean) =>
				Query.make("Prices", {
					description: "",
					params: { store: Id("StoreOpened") },
					sources: { template: (p) => Filter.tag("ItemListed").tracesTo(p.store, { via: "store" }) },
					fold: (f) => (dearest ? f.max("ItemListed", "payload.price") : f.min("ItemListed", "payload.price")),
				}) as unknown as AnyQuery
			const [plan] = fc.sample(History.accepted(shop, { maxEvents: 20, maxRootsPerTag: 2 }).arbitrary, { numRuns: 1, seed: 5 })
			yield* Effect.provide(History.append(History.realise(shop, plan!)), store)
			const answers = Effect.fnUntraced(function* (query: AnyQuery) {
				const warm = Warm.projector({ id: "warm_spec", schema, registry: shop, queries: [query] })
				yield* Effect.provide(Runtime.make(warm.spec).runUntilCaughtUp, store)
				const stores = yield* sql.unsafe<{ id: string }>(`SELECT id FROM ${quoteIdent(table)} WHERE tag = 'StoreOpened'`)
				return yield* Effect.forEach(stores, (s) =>
					Effect.gen(function* () {
						const reference = yield* Queries.run(query as never, { store: s.id } as never, { explain: true }).pipe(Effect.provide(store))
						const read = yield* Effect.provide(
							Effect.flatMap(WarmFolds, (w) => w.read(query, { store: s.id }, reference.frontier)),
							Warm.reads(warm)
						)
						// A frontier before the table's checkpoint: not this table's state, so `None`.
						const behind = yield* Effect.provide(
							Effect.flatMap(WarmFolds, (w) => w.read(query, { store: s.id }, sequencePosition(0))),
							Warm.reads(warm)
						)
						expect(Option.isNone(behind)).toBe(true)
						return { table: warm.plans[0]!.table, warm: plain(Option.getOrThrow(read)), reference: plain(reference.value) }
					})
				)
			})
			const before = yield* answers(make(false))
			const after = yield* answers(make(true))
			expect(before.length).toBeGreaterThan(0)
			for (const a of [...before, ...after]) expect(a.warm).toEqual(a.reference)
			expect(after[0]!.table).not.toBe(before[0]!.table)
			const created = yield* sql.unsafe<{ n: number }>(
				`SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = $1 AND table_name IN ($2, $3)`,
				[schema, before[0]!.table, after[0]!.table]
			)
			expect(created[0]!.n).toBeGreaterThanOrEqual(1)
			yield* sql.unsafe(`DROP SCHEMA IF EXISTS ${quoteIdent(schema)} CASCADE`)
		}).pipe(Effect.scoped, Effect.provide(connection))
	)
})
