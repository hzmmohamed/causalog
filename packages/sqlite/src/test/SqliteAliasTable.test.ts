/** The alias table on the SQLite store (RW02 second half; the contract is `aliasTableContract.ts`). */
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { SqliteClient } from "@effect/sql-sqlite-node"
import { Layer } from "effect"

import { aliasRegistry, aliasTableContract } from "../../../causalog/src/test/aliasTableContract.js"
import { Sqlite } from "../index.js"

const onFile = (filename: string) => Sqlite.layer(aliasRegistry).pipe(Layer.provide(SqliteClient.layer({ filename })))

aliasTableContract("SQLite store", {
	fresh: () => Layer.fresh(onFile(":memory:")),
	reopened: () => {
		const filename = join(mkdtempSync(join(tmpdir(), "causalog-aliases-")), "events.db")
		return [Layer.fresh(onFile(filename)), Layer.fresh(onFile(filename))]
	},
})
