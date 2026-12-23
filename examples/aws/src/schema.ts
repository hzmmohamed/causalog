// The store's schema, applied once by hand until the stack applies it inside the VPC (todo L07): from a host that
// reaches the cluster (AWS CloudShell in a VPC environment on the network's private subnets, for instance), with
// the cluster's login (its secret in Secrets Manager).
//
//   node src/schema.ts 'postgres://<user>:<password>@<cluster endpoint>:5432/shipping?sslmode=require'
import { fileURLToPath } from "node:url"
import { PgClient } from "@effect/sql-pg"
import { Effect, Redacted } from "effect"
import { applyStoreSchema } from "@causalog/postgres"

import { tableName } from "./Shipping.ts"

/** Applies the store's layout over `url`; answers the table and the steps it applied. */
export const apply = (url: string) =>
	applyStoreSchema({ tableName }).pipe(
		Effect.provide(PgClient.layer({ url: Redacted.make(url) })),
		Effect.scoped
	)

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const url = process.argv[2]
	if (url === undefined) throw new Error("usage: node src/schema.ts <connection string>")
	const applied = await Effect.runPromise(apply(url))
	console.log(`${applied.table}: layout ${applied.layout}, ${applied.applied.length} steps applied`)
}
