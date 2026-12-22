// Once per `vitest run`: tags the run, so each test file's database (fileDatabase.setup.ts) carries it; makes sure
// the server has a template database with its own database's extensions (PostGIS) installed, for every file to
// clone; and drops the run's databases after every file. A run on a shared server drops only its own, and leaves the
// template for the next run. On CI (`CI` set) the server goes with the job, so the drops are skipped.
import { createHash, randomBytes } from "node:crypto"
import { PgClient } from "@effect/sql-pg"
import { SqlClient } from "effect/sql"
import { Effect, Redacted } from "effect"

import { runDatabasePrefix, runVariable, serverTemplate, templateVariable } from "./runDatabases.js"

const connect = (url: string, maxConnections: number, applicationName: string) =>
	PgClient.layer({ url: Redacted.make(url), maxConnections, applicationName })

/** The server's template, made when it has none: built under the run's own name, then renamed into place. */
const ensureTemplate = async (url: string, run: string): Promise<string> => {
	const building = `${runDatabasePrefix(run)}template`
	const { template, exists, extensions } = await Effect.runPromise(
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient
			const rows = yield* sql<{ extname: string; extversion: string }>`
				SELECT extname, extversion FROM pg_extension WHERE extname <> 'plpgsql' ORDER BY extname`
			const digest = createHash("sha256")
				.update(rows.map((r) => `${r.extname}@${r.extversion}`).join(","))
				.digest("hex")
				.slice(0, 12)
			const template = serverTemplate(digest)
			const found = yield* sql<{ n: number }>`SELECT 1 AS n FROM pg_database WHERE datname = ${template}`
			if (found.length === 0) yield* sql.unsafe(`CREATE DATABASE ${building}`)
			return { template, exists: found.length > 0, extensions: rows.map((r) => r.extname) }
		}).pipe(Effect.provide(connect(url, 1, "tests:setup")))
	)
	if (exists) return template
	const own = new URL(url)
	own.pathname = `/${building}`
	await Effect.runPromise(
		Effect.flatMap(SqlClient.SqlClient, (sql) =>
			Effect.forEach(extensions, (name) => sql.unsafe(`CREATE EXTENSION IF NOT EXISTS "${name}" CASCADE`), {
				discard: true,
			})
		).pipe(Effect.provide(connect(own.href, 1, "tests:setup")))
	)
	// The rename needs nobody connected to the database: the pool above is closed. Another run may have renamed its
	// own into place meanwhile (duplicate_database): then the run clones that one, and its own is dropped with the
	// run's databases. If the rename failed and there is still no template, the run clones its own.
	return await Effect.runPromise(
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient
			yield* sql.unsafe(`ALTER DATABASE ${building} RENAME TO ${template}`).pipe(Effect.ignore)
			const found = yield* sql<{ n: number }>`SELECT 1 AS n FROM pg_database WHERE datname = ${template}`
			return found.length > 0 ? template : building
		}).pipe(Effect.provide(connect(url, 1, "tests:setup")))
	)
}

export default async function setup(): Promise<() => Promise<void>> {
	const run = randomBytes(3).toString("hex")
	process.env[runVariable] = run
	const url = process.env["GES_PG_URL"]
	if (url) process.env[templateVariable] = await ensureTemplate(url, run)
	return async () => {
		if (!url || process.env["CI"]) return
		// Each drop forces a checkpoint. Issued together, the drops wait on the same checkpoints rather than one
		// after another.
		await Effect.runPromise(
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient
				const rows = yield* sql<{ datname: string }>`
					SELECT datname FROM pg_database WHERE starts_with(datname, ${runDatabasePrefix(run)})`
				yield* Effect.forEach(rows, ({ datname }) => sql.unsafe(`DROP DATABASE IF EXISTS ${datname} WITH (FORCE)`), {
					concurrency: 8,
					discard: true,
				})
			}).pipe(Effect.provide(connect(url, 8, "tests:teardown")))
		)
	}
}
