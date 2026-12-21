// Postgres fixtures. Every test that needs Postgres connects through this file,
// to the server `GES_PG_URL` names (for example
// `postgres://postgres:password@localhost:5416/ges` against compose.yaml's
// Postgres 16). Without `GES_PG_URL` those tests are skipped: `describePg`.
//
// The test files run in parallel (`fileParallelism: true`), so each file gets a
// database of its own: `pgLayer` creates `zz_file_<random>` on the server the
// first time a file connects, and drops it after the file's tests. Table names
// and the projector's schemas therefore never meet another file's.
import { randomBytes } from "node:crypto"
import { SqlClient } from "effect/sql"
import { PgClient } from "@effect/sql-pg"
import { Effect, Layer, Redacted } from "effect"
import { describe } from "@effect/vitest"
import { afterAll } from "vitest"

import { Postgres } from "../index.js"
import { stressRegistry } from "../../../causalog/src/test/fixtures.js"

/** The Postgres the tests use, or `undefined` when `GES_PG_URL` is unset (the tests skip). */
export const pgUrl: string | undefined = process.env["GES_PG_URL"] || undefined

/** Whether the Postgres tests run. */
export const pgEnabled: boolean = pgUrl !== undefined

/** The one-line reason a skipped Postgres suite shows. */
export const pgSkipReason = "skipped: GES_PG_URL is not set"

/**
 * `describe`, skipped with a one-line reason when `GES_PG_URL` is unset. Every
 * Postgres suite uses it, so `pnpm test` without a database lists them skipped.
 */
export const describePg = (name: string, fn: () => void): void => {
	describe.skipIf(!pgEnabled)(pgEnabled ? name : `${name} (${pgSkipReason})`, fn)
}

/** Options a test may set on top of `GES_PG_URL` (another database, a smaller pool, ...). */
export type PgTestOptions = Omit<PgClient.PgPoolConfig, "url">

/** This test file's own database on the `GES_PG_URL` server, created on first use. */
export const fileDatabase = `zz_file_${randomBytes(6).toString("hex")}`

// One statement on `GES_PG_URL`'s own database, outside every test's layer.
const onServer = (url: string, statement: string) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(statement)).pipe(
		Effect.provide(PgClient.layer({ url: Redacted.make(url), maxConnections: 1, applicationName: "tests:admin" })),
		Effect.asVoid
	)

let created: Promise<void> | undefined
const ensureFileDatabase = (url: string): Promise<void> => {
	if (created === undefined) {
		created = Effect.runPromise(onServer(url, `CREATE DATABASE ${fileDatabase}`))
		created.catch(() => {
			created = undefined
		})
	}
	return created
}

if (pgUrl !== undefined) {
	const url = pgUrl
	afterAll(async () => {
		if (created === undefined) return
		await created.catch(() => undefined)
		await Effect.runPromise(onServer(url, `DROP DATABASE IF EXISTS ${fileDatabase} WITH (FORCE)`))
	}, 30_000)
}

/**
 * The Postgres start-up of the tests: a client for `GES_PG_URL`'s server, in
 * this file's own database (`fileDatabase`) unless `options.database` names
 * another, with `options` on top (explicit fields win over the URL's). Every
 * Postgres layer of the tests is built here, so a harness that starts Postgres
 * another way (the Alchemy test) replaces this one function.
 */
export const pgLayer = (
	options: PgTestOptions = {}
): Layer.Layer<SqlClient.SqlClient | PgClient.PgClient, unknown> => {
	const url = pgUrl
	if (url === undefined) return Layer.effectDiscard(Effect.die(new Error("GES_PG_URL is not set"))) as never
	// The database goes in the URL, not in `database`: the store's LISTEN connection takes the URL's
	// database over a `database` option, so a store on `{ url, database }` would listen elsewhere.
	const { database, ...rest } = options
	const own = new URL(url)
	own.pathname = `/${database ?? fileDatabase}`
	return Layer.unwrap(
		Effect.promise(() => ensureFileDatabase(url)).pipe(
			Effect.as(PgClient.layer({ url: Redacted.make(own.href), ...rest }))
		)
	)
}

/** The database client of most Postgres tests. */
export const TestSqlLayer = pgLayer()

// MainTestLayer is Postgres-backed — used by the PostgresGraphEventStore
// integration/perf tests, whose whole purpose is exercising the Postgres impl.
export const MainTestLayer = Postgres.layer(stressRegistry, {
	tableName: "test_events",
}).pipe(Layer.provideMerge(TestSqlLayer))

export const truncate = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient
	yield* sql`DELETE FROM ${sql("test_events")}`
})
