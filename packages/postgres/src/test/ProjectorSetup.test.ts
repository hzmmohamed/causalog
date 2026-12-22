import { SqlClient } from "effect/sql"
import { expect, it } from "@effect/vitest"
import { Effect, Exit, Ref } from "effect"

import { builderSetupHashes, runBuilderSetup } from "../../../causalog/src/projector/Setup.js"
import { isTransientCause } from "../../../causalog/src/TransientError.js"
import { describePg, TestSqlLayer } from "./postgresFixtures.js"

const schema = `test_projector_setup_${process.pid}`

const hashes = (setupSource: string) =>
	builderSetupHashes({ schema, projectorId: "p", setupSource, builderDdl: "" })

const dropSchema = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient
	yield* sql`DROP SCHEMA IF EXISTS ${sql(schema)} CASCADE`
})

const withFreshSchema = <A, E, R>(test: Effect.Effect<A, E, R>) =>
	dropSchema.pipe(
		Effect.andThen(test),
		Effect.ensuring(Effect.orDie(dropSchema)),
		Effect.provide(TestSqlLayer)
	)

describePg("the setup gate, for an old builder", () => {
	it.effect("runs the DDL once per setup text, and again when it changes", () =>
		withFreshSchema(
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient
				const runs = yield* Ref.make(0)
				const apply = Ref.update(runs, (n) => n + 1).pipe(
					Effect.andThen(sql`CREATE TABLE IF NOT EXISTS things (id TEXT PRIMARY KEY)`)
				)
				const setup = (source: string) =>
					runBuilderSetup({ schema, projectorId: "p", hashes: hashes(source), apply }).pipe(
						Effect.map((o) => o.ran)
					)

				expect(yield* setup("v1")).toBe(true)
				expect(yield* setup("v1")).toBe(false)
				expect(yield* setup("v2")).toBe(true)
				expect(yield* setup("v2")).toBe(false)
				expect(yield* Ref.get(runs)).toBe(2)

				// search_path was the projector's schema while it ran
				const [row] = yield* sql<{ present: boolean }>`
					SELECT to_regclass(format('%I.things', ${schema}::text)) IS NOT NULL AS present`
				expect(row?.present).toBe(true)

				// Dropping the schema forgets the record: the next start rebuilds
				yield* dropSchema
				expect(yield* setup("v2")).toBe(true)
			})
		)
	)

	it.effect("accepts a row recorded under the old builders' version string, and restamps its hash alone", () =>
		withFreshSchema(
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient
				const runs = yield* Ref.make(0)
				const apply = Ref.update(runs, (n) => n + 1).pipe(
					Effect.andThen(sql`CREATE TABLE IF NOT EXISTS things (id TEXT PRIMARY KEY)`)
				)
				const setup = runBuilderSetup({ schema, projectorId: "p", hashes: hashes("v1"), apply })
				expect((yield* setup).ran).toBe(true)
				const [old] = hashes("v1").accepted
				yield* sql`UPDATE ${sql(schema)}.projection_setup SET setup_hash = ${old!}, applied_at = '2026-01-02T03:04:05Z'`

				expect((yield* setup).ran).toBe(false)
				expect(yield* Ref.get(runs)).toBe(1)
				const [row] = yield* sql<{ setup_hash: string; applied_at: string }>`
					SELECT setup_hash, to_char(applied_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS') AS applied_at
					FROM ${sql(schema)}.projection_setup`.withoutTransform
				expect(row).toEqual({ setup_hash: hashes("v1").hash, applied_at: "2026-01-02T03:04:05" })
				expect(hashes("v1").hash).not.toBe(old)
			})
		)
	)

	it.effect("rolls back and records nothing when the DDL fails", () =>
		withFreshSchema(
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient
				const failing = runBuilderSetup({
					schema,
					projectorId: "p",
					hashes: hashes("bad"),
					apply: sql`CREATE TABLE things (id TEXT PRIMARY KEY, id TEXT)`.pipe(Effect.asVoid),
				})
				expect(Exit.isFailure(yield* Effect.exit(failing))).toBe(true)
				const [row] = yield* sql<{ present: boolean }>`
					SELECT to_regclass(format('%I.projection_setup', ${schema}::text)) IS NOT NULL AS present`
				expect(row?.present).toBe(false)
			})
		)
	)

	it.effect("gives up a blocked lock wait with a transient lock timeout", () =>
		withFreshSchema(
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient
				const table = (source: string, ddl: string) =>
					runBuilderSetup({
						schema,
						projectorId: "p",
						hashes: hashes(source),
						apply: sql.unsafe(ddl).pipe(Effect.asVoid),
						lockTimeout: "300 millis",
					}).pipe(Effect.map((o) => o.ran))
				yield* table("v1", "CREATE TABLE IF NOT EXISTS things (id TEXT PRIMARY KEY)")

				// A reader holding ACCESS SHARE in an open transaction, as a
				// long read-API query or another projector's restate would
				const exit = yield* Effect.scoped(
					Effect.gen(function* () {
						const reader = yield* sql.reserve
						yield* reader.executeRaw("BEGIN", [])
						yield* reader.executeRaw(`LOCK TABLE "${schema}".things IN ACCESS SHARE MODE`, [])
						yield* Effect.addFinalizer(() => Effect.ignore(reader.executeRaw("ROLLBACK", [])))
						return yield* Effect.exit(
							table("v2", "ALTER TABLE things ADD COLUMN IF NOT EXISTS name TEXT")
						)
					})
				)
				expect(Exit.isFailure(exit) && isTransientCause(exit.cause)).toBe(true)

				// Once the reader is gone, the same setup goes through
				expect(yield* table("v2", "ALTER TABLE things ADD COLUMN IF NOT EXISTS name TEXT")).toBe(
					true
				)
			})
		)
	)

	it.effect("resolves a schema name with capitals as the old builders' handlers do", () => {
		// As written, unquoted: Postgres folds it to lower case, in the setup and in the handlers alike.
		const mixed = `Test_Projector_Setup_Mixed_${process.pid}`
		const folded = mixed.toLowerCase()
		const drop = Effect.flatMap(SqlClient.SqlClient, (sql) =>
			Effect.andThen(sql`DROP SCHEMA IF EXISTS ${sql(mixed)} CASCADE`, sql`DROP SCHEMA IF EXISTS ${sql(folded)} CASCADE`)
		)
		return Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient
			yield* drop
			yield* sql`CREATE SCHEMA ${sql(folded)}`
			const outcome = yield* runBuilderSetup({
				schema: mixed,
				projectorId: "p",
				hashes: builderSetupHashes({ schema: mixed, projectorId: "p", setupSource: "mixed", builderDdl: "" }),
				apply: Effect.asVoid(sql`CREATE TABLE IF NOT EXISTS things (id TEXT PRIMARY KEY)`),
			})
			expect(outcome.ran).toBe(true)
			// A handler's statement, as the old builders' schemaSql sends it (RelationalProjector.ts, makeSchemaSql).
			yield* sql.withTransaction(
				Effect.andThen(
					sql`SELECT set_config('search_path', ${`${mixed}, public`}, true)`,
					sql`INSERT INTO things (id) VALUES ('a')`
				)
			)
			const [where] = yield* sql<{ schema: string; n: number }>`
				SELECT n.nspname AS schema, (SELECT count(*)::int FROM ${sql(folded)}.things) AS n
				FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
				WHERE c.relname = 'things' AND n.nspname IN (${mixed}, ${folded})
			`.withoutTransform
			expect(where).toEqual({ schema: folded, n: 1 })
		}).pipe(Effect.ensuring(Effect.orDie(drop)), Effect.provide(TestSqlLayer))
	})
})
