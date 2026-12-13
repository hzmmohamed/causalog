// Step 7, without Alchemy: apply the store's schema once, from the deploying machine, before the server starts.
//
//   DATABASE_URL=postgres://… node src/migrate.ts
import { fileURLToPath } from "node:url"
import { Effect } from "effect"
import { applyStoreSchema } from "graph-eventstore-postgres"

import { Database, tableName } from "./database.ts"

/** Brings the database to this build's layout; running it again applies nothing. */
export const migrate = applyStoreSchema({ tableName }).pipe(Effect.provide(Database))

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const applied = await Effect.runPromise(migrate)
	console.log(`store schema applied to ${applied.table}`)
}
