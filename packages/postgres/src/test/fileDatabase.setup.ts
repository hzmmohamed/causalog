// Before each test file (vitest `setupFiles`): a database of the file's own on
// the `GES_PG_URL` server, and `GES_PG_URL` pointed at it. The file's stores,
// tables, projector schemas and projector setups (which take one lock per
// database) then never meet another file's, so the files run in parallel.
// The database is a clone of the run's template (globalSetup.ts), which has the
// server database's extensions already: cloning is faster than installing PostGIS
// per file. globalSetup.ts drops the run's databases after every file.
import { randomBytes } from "node:crypto"
import { PgClient } from "@effect/sql-pg"
import { SqlClient } from "effect/sql"
import { Effect, Redacted } from "effect"

import { baseUrlVariable, runDatabasePrefix, runVariable, templateVariable } from "./runDatabases.js"

// A worker runs several files: the server's own URL is kept aside on the first.
const base = process.env[baseUrlVariable] || process.env["GES_PG_URL"] || undefined

if (base !== undefined) {
	process.env[baseUrlVariable] = base
	const database = `${runDatabasePrefix(process.env[runVariable] ?? "adhoc")}${randomBytes(6).toString("hex")}`
	const template = process.env[templateVariable]
	const own = new URL(base)
	own.pathname = `/${database}`
	const connect = (url: string) =>
		PgClient.layer({ url: Redacted.make(url), maxConnections: 1, applicationName: "tests:setup" })
	const extensions = await Effect.runPromise(
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient
			if (template !== undefined) {
				yield* sql.unsafe(`CREATE DATABASE ${database} TEMPLATE ${template}`)
				return []
			}
			// No template (a setup file run without globalSetup.ts): the extensions of the server's database, installed
			// here (PostGIS: the image installs it there, not in template1).
			yield* sql.unsafe(`CREATE DATABASE ${database}`)
			const rows = yield* sql<{ extname: string }>`SELECT extname FROM pg_extension WHERE extname <> 'plpgsql'`
			return rows.map((r) => r.extname)
		}).pipe(Effect.provide(connect(base)))
	)
	if (extensions.length > 0)
		await Effect.runPromise(
			Effect.flatMap(SqlClient.SqlClient, (sql) =>
				Effect.forEach(extensions, (name) => sql.unsafe(`CREATE EXTENSION IF NOT EXISTS "${name}" CASCADE`), {
					discard: true,
				})
			).pipe(Effect.provide(connect(own.href)))
		)
	process.env["GES_PG_URL"] = own.href
}
