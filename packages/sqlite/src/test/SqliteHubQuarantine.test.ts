/** The hub's quarantine end to end (SEC02) on the SQLite store. */
import { SqliteClient } from "@effect/sql-sqlite-node"
import { Layer } from "effect"

import { quarantineHubContract } from "../../../sync/src/test/quarantineHubContract.js"
import { Sqlite } from "../index.js"

quarantineHubContract("SQLite store", {
	store: (registry) =>
		Layer.fresh(Sqlite.layer(registry).pipe(Layer.provide(SqliteClient.layer({ filename: ":memory:" })))),
})
