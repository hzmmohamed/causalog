import { Layer } from "effect"

import { quarantineContract } from "../../../causalog/src/test/quarantineContract.js"
import { layoutRegistry } from "../../../causalog/src/test/layoutContract.js"
import { Postgres } from "../index.js"
import { describePg, TestSqlLayer } from "./postgresFixtures.js"

/** A store over a table of its own, so each test starts with an empty quarantine. */
const onTable = (tableName: string) =>
	Layer.fresh(Postgres.layer(layoutRegistry, { tableName }).pipe(Layer.provide(TestSqlLayer)))

const freshTable = () => `quarantine_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`

describePg("Postgres store", () => {
	quarantineContract("Postgres store", {
		fresh: () => onTable(freshTable()),
		reopened: () => {
			const table = freshTable()
			return [onTable(table), onTable(table)]
		},
	})
})
