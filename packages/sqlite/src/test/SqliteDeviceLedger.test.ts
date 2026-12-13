import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { SqliteClient } from "@effect/sql-sqlite-node"
import { Layer } from "effect"

import { deviceLedgerContract } from "../../../causalog/src/test/deviceLedgerContract.js"
import { layoutRegistry } from "../../../causalog/src/test/layoutContract.js"
import { Sqlite } from "../index.js"

const onFile = (filename: string) =>
	Sqlite.layer(layoutRegistry).pipe(Layer.provide(SqliteClient.layer({ filename })))

deviceLedgerContract("SQLite store", {
	fresh: () => Layer.fresh(onFile(":memory:")),
	reopened: () => {
		const filename = join(mkdtempSync(join(tmpdir(), "causalog-ledger-")), "events.db")
		return [Layer.fresh(onFile(filename)), Layer.fresh(onFile(filename))]
	},
})
