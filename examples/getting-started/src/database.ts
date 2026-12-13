// Step 7 of the guide, without Alchemy (docs-site/guide/deploying.md): every value the deployment reads comes from
// `Config`, so it is set in the host's environment and nothing else needs to agree with it.
import { PgClient } from "@effect/sql-pg"
import { Config } from "effect"

/** The store's table (its side tables are named after it). */
export const tableName = "library_events"

/** The Postgres connection, from `DATABASE_URL`. */
export const Database = PgClient.layerConfig({ url: Config.Redacted("DATABASE_URL") })
