/** The hub's quarantine end to end (SEC02) on the Postgres store, a table of its own per test. */
import { Layer } from "effect"

import { quarantineHubContract } from "../../../sync/src/test/quarantineHubContract.js"
import { Postgres } from "../index.js"
import { describePg, TestSqlLayer } from "./postgresFixtures.js"

describePg("Postgres store", () => {
	quarantineHubContract("Postgres store", {
		store: (registry) =>
			Layer.fresh(
				Postgres.layer(registry, {
					tableName: `quarantine_hub_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`,
				}).pipe(Layer.provide(TestSqlLayer))
			),
	})
})
