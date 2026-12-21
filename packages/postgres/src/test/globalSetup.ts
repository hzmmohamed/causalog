// Once per `vitest run`: tags the run, so each test file's database
// (fileDatabase.setup.ts) carries it, and drops the run's databases after every
// file. A run on a shared server drops only its own. On CI (`CI` set) the server
// goes with the job, so the drops, each of which forces a checkpoint, are skipped.
import { randomBytes } from "node:crypto"
import { PgClient } from "@effect/sql-pg"
import { SqlClient } from "effect/sql"
import { Effect, Redacted } from "effect"

import { runDatabasePrefix, runVariable } from "./runDatabases.js"

export default function setup(): () => Promise<void> {
	const run = randomBytes(3).toString("hex")
	process.env[runVariable] = run
	return async () => {
		const url = process.env["GES_PG_URL"]
		if (!url || process.env["CI"]) return
		await Effect.runPromise(
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient
				const rows = yield* sql<{ datname: string }>`
					SELECT datname FROM pg_database WHERE starts_with(datname, ${runDatabasePrefix(run)})`
				for (const { datname } of rows) yield* sql.unsafe(`DROP DATABASE IF EXISTS ${datname} WITH (FORCE)`)
			}).pipe(
				Effect.provide(PgClient.layer({ url: Redacted.make(url), maxConnections: 1, applicationName: "tests:teardown" }))
			)
		)
	}
}
