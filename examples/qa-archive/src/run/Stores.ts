/** The stores a stage runs on: Postgres (the one that evolves stage over stage), SQLite and memory (always fresh). */
import { PgClient } from "@effect/sql-pg"
import { SqliteClient } from "@effect/sql-sqlite-node"
import { Postgres } from "@causalog/postgres"
import { Sqlite } from "@causalog/sqlite"
import { Memory } from "causalog/memory"
import { Layer, Redacted } from "effect"
import { registryAt } from "../model.ts"

export type StoreName = "postgres" | "sqlite" | "memory"
export const STORES: ReadonlyArray<StoreName> = ["postgres", "sqlite", "memory"]

/** The events table of the example's Postgres store. */
export const TABLE = "qa_events"

export interface StoreOptions {
	/** Postgres's connection string. */
	readonly pgUrl?: string
	/** The Postgres events table (`qa_events`). */
	readonly tableName?: string
	/** The SQLite file. */
	readonly sqliteFile?: string
}

/** The Postgres client for `url`. */
export const pgClient = (url: string) => PgClient.layer({ url: Redacted.make(url) })

/**
 * The store at stage `n`. Postgres is the serverless store, which runs no DDL: the runner applies its layout
 * first (`Postgres.migrate`), as a deploy does. SQLite migrates its own file.
 */
export const storeLayer = (store: StoreName, n: number, options: StoreOptions = {}) => {
	const registry = registryAt(n)
	switch (store) {
		case "memory":
			return Memory.layer(registry)
		case "sqlite":
			return Sqlite.layer(registry).pipe(Layer.provide(SqliteClient.layer({ filename: options.sqliteFile ?? ":memory:" })))
		case "postgres": {
			if (options.pgUrl === undefined) throw new Error("the Postgres store needs a connection string (GES_PG_URL)")
			return Postgres.layerServerless(registry, { tableName: options.tableName ?? TABLE }).pipe(
				Layer.provide(pgClient(options.pgUrl))
			)
		}
	}
}
