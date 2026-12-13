import { Layer } from "effect"

import { deviceLedgerContract } from "../../../causalog/src/test/deviceLedgerContract.js"
import { layoutRegistry } from "../../../causalog/src/test/layoutContract.js"
import { Postgres } from "../index.js"
import { describePg, pgLayer } from "./postgresFixtures.js"

/** A store over a table of its own, so each test starts with an empty ledger. */
const onTable = (tableName: string) =>
	Layer.fresh(Postgres.layer(layoutRegistry, { tableName }).pipe(Layer.provide(pgLayer({ max: 2 }))))

const freshTable = () => `ledger_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`

describePg("Postgres store", () => {
	deviceLedgerContract("Postgres store", {
		fresh: () => onTable(freshTable()),
		reopened: () => {
			const table = freshTable()
			return [onTable(table), onTable(table)]
		},
	})
})
