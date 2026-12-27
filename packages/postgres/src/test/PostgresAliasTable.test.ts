/** The alias table on the Postgres store (RW02 second half; the contract is `aliasTableContract.ts`). */
import { Layer } from "effect"

import { aliasRegistry, aliasTableContract } from "../../../causalog/src/test/aliasTableContract.js"
import { Postgres } from "../index.js"
import { describePg, TestSqlLayer } from "./postgresFixtures.js"

/** A store over a table of its own, keeping a sync queue, so each test starts empty. */
const onTable = (tableName: string) =>
	Layer.fresh(Postgres.layerQueue(aliasRegistry, { tableName, syncQueue: true }).pipe(Layer.provide(TestSqlLayer)))

const freshTable = () => `aliases_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`

describePg("Postgres store", () => {
	aliasTableContract("Postgres store", {
		fresh: () => onTable(freshTable()),
		reopened: () => {
			const table = freshTable()
			return [onTable(table), onTable(table)]
		},
	})
})
