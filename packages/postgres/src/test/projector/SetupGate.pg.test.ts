/**
 * #200's guards (T40-5, batch 3's N9): a `projection_setup` row that `main`
 * wrote before T40 merged the two setup gates is still accepted after it.
 * An old builder's row is hashed under `projector-setup/v1`, a declared
 * projector's under `projector-declared-setup/v2`.
 *
 * The rows were recorded from `main` at 07284303: each projector below was
 * run once in its fixed schema with nothing set up, and its row read back
 * (`to_jsonb`). They are written here as literals, so the guards never compute
 * an old hash with the code T40 rewrites. Each guard creates the tables
 * `main`'s setup left (read from the catalog in the same run), inserts the
 * recorded rows with a fixed `applied_at`, and starts and catches up the
 * projectors: no setup may run. The gate may restamp a row's hash, and
 * nothing else.
 *
 * The schemas are fixed, since the schema is part of the hash. Each Postgres
 * test file has a database of its own (fileDatabase.setup.ts), so a fixed name
 * meets no other file. The harness's projectors run in random scratch schemas,
 * so `withOldProjector`'s build returns the projector bound to the fixed
 * schema (and the scratch schema gets a view of the fixed schema's
 * checkpoints, which the harness reads to see it caught up), and the declared
 * projector is caught up against the store `withProjector` builds.
 */
import { expect, it } from "@effect/vitest"
import { SqlClient } from "effect/sql"
import { Effect, Ref, Schema as S } from "effect"
import * as Arr from "effect/Array"

import { describePg } from "../postgresFixtures.js"
import { DraftEventChain } from "../../../../causalog/src/DraftEventChain.js"
import { EventStore } from "../../../../causalog/src/EventStore.js"
import * as Registry from "../../../../causalog/src/Registry.js"
import { RelationalProjector } from "../../../../causalog/src/RelationalProjector.js"
import { Sequenced } from "../../../../causalog/src/StoreCapabilities.js"
import { Projector } from "../../../../causalog/src/projector/Builder.js"
import { ddl } from "../../../../causalog/src/projector/Ddl.js"
import type { DdlText } from "../../../../causalog/src/projector/Ddl.js"
import { Freshness } from "../../../../causalog/src/projector/Freshness.js"
import { raw } from "../../../../causalog/src/projector/SqlIntent.js"
import * as ProjectorTesting from "../../../../causalog/src/projector/testing.js"

const registry = Registry.define({
	T: {
		Counted: { payload: { n: S.Number }, oneFactPer: ["n"] },
	},
})

type StoreContext = Effect.Success<ReturnType<typeof ProjectorTesting.memoryStore>>

const V1_SCHEMA = "zz_projtest_setup_v1"
const V2_SCHEMA = "zz_projtest_setup_v2"

/** A fixed `applied_at`, far from now(), so a setup that records itself shows. */
const APPLIED_AT = "2026-01-02T03:04:05+00:00"

/** The rows `main` (07284303) recorded, one per projector, `applied_at` aside. */
const RECORDED = {
	setup_v1_a: {
		setup_hash: "6a7a80548b6a0df43a3eefb58edbc461f69edabf1074871b980158ec5e618d1f",
		version: 0,
		model_hash: null,
		details: null,
	},
	setup_v1_b: {
		setup_hash: "d1680028903324128287ee9413afb24c629674e1fabca56b9a86f8f497a6d672",
		version: 0,
		model_hash: null,
		details: null,
	},
	setup_v2_a: {
		setup_hash: "f29723a9934f4839860219c845d7830efbd7cefbfed15c6aaa9f4bb40b73bc6b",
		version: 0,
		model_hash: "737ccc1fc065031ab0bcfd5431a25a91e7711d8493c29c155419d29fc0a5b261",
		details: {
			plan: [
				"create table applied_a__rows",
				"create column applied_a__rows.__created_at",
				"create column applied_a__rows.__created_event",
				"create column applied_a__rows.__deleted",
				"create column applied_a__rows.__deleted_event",
				"create view applied_a",
				"comment table applied_a__rows",
				"comment view applied_a",
				"comment column applied_a.event_id",
				"comment column applied_a.n",
			],
			layout: { changed: [], version: 2 },
			replay: false,
			toVersion: 0,
			undeclared: [],
			fromVersion: null,
		},
	},
	setup_v2_b: {
		setup_hash: "baac4d34d9b238e7d82d125181b9a38f29e472fd0f13b469dc8fd9859abe36a9",
		version: 0,
		model_hash: "352768ad16a11df6ad7ea80e910013b454858ecc4d7a3fb382dc9cd62f62a29b",
		details: {
			plan: [
				"create table applied_b__rows",
				"create column applied_b__rows.__created_at",
				"create column applied_b__rows.__created_event",
				"create column applied_b__rows.__deleted",
				"create column applied_b__rows.__deleted_event",
				"create view applied_b",
				"comment table applied_b__rows",
				"comment view applied_b",
				"comment column applied_b.event_id",
				"comment column applied_b.n",
			],
			layout: { changed: [], version: 2 },
			replay: false,
			toVersion: 0,
			undeclared: ["applied_a", "applied_a__rows"],
			fromVersion: null,
		},
	},
} as const

type Recorded = keyof typeof RECORDED

/** Each projector's own table, so two projectors of one schema never meet. */
const TABLE = {
	setup_v1_a: "applied_a",
	setup_v1_b: "applied_b",
	setup_v2_a: "applied_a",
	setup_v2_b: "applied_b",
} as const satisfies Record<Recorded, string>

/** An old builder, with a setup identity (so its hash is not its setup's source text); counts its setup runs. */
const oldBuilder = (id: "setup_v1_a" | "setup_v1_b", setupRuns: Ref.Ref<number>) =>
	RelationalProjector.for(registry)
		.withId(id)
		.withName(`Setup gate ${id}`)
		.withSchema(V1_SCHEMA)
		.withSetupIdentity({ revision: 1, tables: [TABLE[id]] })
		.events(["Counted"])
		.setup((sql, schemaSql) =>
			Effect.asVoid(
				Ref.update(setupRuns, (n) => n + 1).pipe(
					Effect.andThen(
						schemaSql`CREATE TABLE IF NOT EXISTS ${sql(TABLE[id])} (event_id TEXT PRIMARY KEY, n INTEGER NOT NULL)`
					)
				)
			)
		)
		.handle("Counted", (e, sql, schemaSql) =>
			Effect.asVoid(schemaSql`INSERT INTO ${sql(TABLE[id])} (event_id, n) VALUES (${e.id}, ${e.payload.n})`)
		)
		.build()

/** A declared projector with no escape. */
const declaredOf = <const Table extends string>(id: "setup_v2_a" | "setup_v2_b", table: Table, text: DdlText) =>
	Projector.for(registry)
		.withId(id)
		.withName(`Setup gate ${id}`)
		.withSchema(V2_SCHEMA)
		.freshness(Freshness.INTERACTIVE)
		.table(table, text)
		.events(["Counted"])
		.on("Counted", (e, ctx) =>
			Effect.succeed([
				raw(ctx.sql`INSERT INTO ${ctx.sql(table)} (event_id, n) VALUES (${e.id}, ${e.payload.n})`, {
					writes: [table],
				}),
			])
		)
		.build()

const declared = {
	setup_v2_a: () =>
		declaredOf("setup_v2_a", "applied_a", ddl`CREATE TABLE applied_a (event_id TEXT PRIMARY KEY, n INTEGER NOT NULL)`),
	setup_v2_b: () =>
		declaredOf("setup_v2_b", "applied_b", ddl`CREATE TABLE applied_b (event_id TEXT PRIMARY KEY, n INTEGER NOT NULL)`),
}

const dropSchema = (schema: string) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`))

/** In `schema`, dropped before and after. */
const inFixedSchema = <A, E, R>(schema: string, body: Effect.Effect<A, E, R>) =>
	dropSchema(schema).pipe(
		Effect.andThen(body),
		Effect.ensuring(Effect.orDie(dropSchema(schema))),
		Effect.provide(ProjectorTesting.layer)
	)

/** The bookkeeping tables `main`'s setups left: the checkpoints with every column, `projection_setup` with its newer ones. */
const bookkeepingTables = (schema: string) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		Effect.andThen(
			sql.unsafe(`CREATE TABLE ${schema}.projection_checkpoints (
				projection_id TEXT PRIMARY KEY,
				last_sequence_number BIGINT NOT NULL,
				owner_epoch BIGINT NOT NULL DEFAULT 0,
				advanced_at TIMESTAMPTZ,
				oldest_pending_persisted_at TIMESTAMPTZ,
				requirement_ms INTEGER,
				paused BOOLEAN
			)`),
			sql.unsafe(`CREATE TABLE ${schema}.projection_setup (
				projection_id TEXT PRIMARY KEY,
				setup_hash TEXT NOT NULL,
				applied_at TIMESTAMPTZ NOT NULL DEFAULT now(),
				version INT NOT NULL DEFAULT 0,
				model_hash TEXT,
				details JSONB
			)`)
		)
	)

/** What the old builders' setups left in `zz_projtest_setup_v1`. */
const v1Tables = Effect.flatMap(SqlClient.SqlClient, (sql) =>
	Effect.gen(function* () {
		yield* sql.unsafe(`CREATE SCHEMA ${V1_SCHEMA}`)
		for (const table of ["applied_a", "applied_b"]) {
			yield* sql.unsafe(`CREATE TABLE ${V1_SCHEMA}.${table} (event_id TEXT PRIMARY KEY, n INTEGER NOT NULL)`)
		}
		yield* bookkeepingTables(V1_SCHEMA)
	})
)

/** What the declared setups left in `zz_projtest_setup_v2`: each table stored with its tombstones, read through a view. */
const v2Tables = Effect.flatMap(SqlClient.SqlClient, (sql) =>
	Effect.gen(function* () {
		yield* sql.unsafe(`CREATE SCHEMA ${V2_SCHEMA}`)
		for (const table of ["applied_a", "applied_b"]) {
			yield* sql.unsafe(`CREATE TABLE ${V2_SCHEMA}.${table}__rows (
				event_id TEXT PRIMARY KEY,
				n INTEGER,
				__created_at TIMESTAMPTZ DEFAULT '-infinity'::timestamptz,
				__created_event TEXT DEFAULT '',
				__deleted TIMESTAMPTZ,
				__deleted_event TEXT
			)`)
			yield* sql.unsafe(`CREATE VIEW ${V2_SCHEMA}.${table} AS
				SELECT event_id, n FROM ${V2_SCHEMA}.${table}__rows r
				WHERE __created_event IS NOT NULL
				  AND (__deleted IS NULL OR ROW(__created_at, __created_event COLLATE "C") > ROW(__deleted, __deleted_event COLLATE "C"))`)
		}
		yield* bookkeepingTables(V2_SCHEMA)
	})
)

/** Inserts the recorded row of each of `ids`, stamped `APPLIED_AT`. */
const insertRecorded = (schema: string, ids: ReadonlyArray<Recorded>) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		Effect.forEach(
			ids,
			(id) => {
				const row = RECORDED[id]
				const details = row.details === null ? null : JSON.stringify(row.details)
				return sql`
					INSERT INTO ${sql(schema)}.projection_setup (projection_id, setup_hash, applied_at, version, model_hash, details)
					VALUES (${id}, ${row.setup_hash}, ${APPLIED_AT}::timestamptz, ${row.version}, ${row.model_hash}, ${details}::jsonb)
				`
			},
			{ discard: true }
		)
	)

/** The row of `id` as it stands, `applied_at` in UTC. */
const setupRow = (schema: string, id: Recorded) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		sql<{
			setup_hash: string
			applied_at: string
			version: number
			model_hash: string | null
			details: unknown
		}>`
			SELECT setup_hash, to_char(applied_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"+00:00"') AS applied_at,
			       version, model_hash, details
			FROM ${sql(schema)}.projection_setup WHERE projection_id = ${id}
		`.withoutTransform.pipe(Effect.map((rows) => rows[0]))
	)

/** The recorded row is as inserted, its hash aside (the gate may restamp it). */
const expectAccepted = (schema: string, id: Recorded) =>
	Effect.gen(function* () {
		const row = yield* setupRow(schema, id)
		const recorded = RECORDED[id]
		expect(row?.applied_at).toBe(APPLIED_AT)
		expect(row?.version).toBe(recorded.version)
		expect(row?.model_hash).toBe(recorded.model_hash)
		expect(row?.details).toEqual(recorded.details)
		expect(row?.setup_hash).not.toBe("")
	})

const append = (store: StoreContext, ns: ReadonlyArray<number>) =>
	Effect.provide(
		Effect.flatMap(EventStore, (s) =>
			s.append(
				DraftEventChain.concat(
					Arr.map(ns, (n) => DraftEventChain.create(registry).add({ tag: "Counted", payload: { n }, backlinks: {} }))
				)
			)
		),
		store
	)

const head = (store: StoreContext) =>
	Effect.provide(
		Effect.flatMap(Sequenced, (s) => s.head.current),
		store
	)

const rowCount = (schema: string, table: string) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		sql
			.unsafe<{ n: number }>(`SELECT count(*)::int AS n FROM ${schema}.${table}`)
			.withoutTransform.pipe(Effect.map((rows) => rows[0]?.n ?? 0))
	)

/** The old projector `id`, started and caught up through `withOldProjector`, in the fixed schema. */
const catchUpOld = (id: "setup_v1_a" | "setup_v1_b", store: StoreContext, setupRuns: Ref.Ref<number>) =>
	ProjectorTesting.withOldProjector(
		id,
		() => oldBuilder(id, setupRuns),
		store,
		(o) =>
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient
				yield* sql.unsafe(
					`CREATE VIEW ${o.schema}.projection_checkpoints AS SELECT * FROM ${V1_SCHEMA}.projection_checkpoints`
				)
				return yield* o.run
			}),
		{ timeout: "20 seconds" }
	)

describePg("#200 setup gate: rows recorded under the old version strings", () => {
	it.live(
		"#200: an old builder's setup recorded under projector-setup/v1 does not run again",
		() =>
			inFixedSchema(
				V1_SCHEMA,
				Effect.scoped(
					Effect.gen(function* () {
						yield* v1Tables
						yield* insertRecorded(V1_SCHEMA, ["setup_v1_a", "setup_v1_b"])
						const store = yield* ProjectorTesting.memoryStore(registry)
						yield* append(store, [1, 2, 3])
						const setupRuns = yield* Ref.make(0)
						for (const id of ["setup_v1_a", "setup_v1_b"] as const) {
							expect(yield* catchUpOld(id, store, setupRuns)).toBe(yield* head(store))
							expect(yield* Ref.get(setupRuns)).toBe(0)
							expect(yield* rowCount(V1_SCHEMA, TABLE[id])).toBe(3)
							yield* expectAccepted(V1_SCHEMA, id)
						}
					})
				)
			),
		30_000
	)

	it.live(
		"#200: a declared projector's setup recorded under projector-declared-setup/v2 does not run again",
		() =>
			inFixedSchema(
				V2_SCHEMA,
				Effect.gen(function* () {
					yield* v2Tables
					yield* insertRecorded(V2_SCHEMA, ["setup_v2_a", "setup_v2_b"])
					for (const id of ["setup_v2_a", "setup_v2_b"] as const) {
						const projector = declared[id]()
						yield* ProjectorTesting.withProjector(projector.spec, (h) =>
							Effect.gen(function* () {
								const store = yield* h.withStore(Effect.context<ProjectorTesting.StoreContext>())
								yield* append(store, [1, 2, 3, 4, 5])
								expect(yield* h.withStore(projector.runUntilCaughtUp)).toBe(yield* head(store))
							})
						)
						expect(yield* rowCount(V2_SCHEMA, TABLE[id])).toBe(5)
						yield* expectAccepted(V2_SCHEMA, id)
					}
				})
			),
		30_000
	)
})
