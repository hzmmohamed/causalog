// The SQLite database (`--template sqlite`): one file on the machine the server runs on. Its path comes from
// `Config`, so it is set in the host's environment.
import { SqliteClient } from "@effect/sql-sqlite-node"
import { Config } from "effect"

/** The store's table (its side tables are named after it). */
export const tableName = "library_events"

/** The database file, from `DATABASE_FILE` (default `library.db`, in the folder the server starts in). */
export const Database = SqliteClient.layerConfig({
	filename: Config.String("DATABASE_FILE").pipe(Config.withDefault("library.db")),
})
