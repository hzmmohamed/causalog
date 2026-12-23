// The store's schema, applied once by hand until the stack applies it inside the VPC (todo L07): from a host that
// reaches the cluster (AWS CloudShell in a VPC environment on the network's private subnets, for instance), with
// the cluster's login as its secret holds it (`aws secretsmanager get-secret-value … --query SecretString`).
//
//   node src/schema.ts <cluster endpoint> <secret.json> [<CA bundle.pem>]
//
// The connection is encrypted. Without a CA bundle the server's certificate is not verified (as the writer's store
// does by default); with one (the RDS bundle, `https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem`)
// it is, and a server it does not vouch for is refused.
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { PgClient } from "@effect/sql-pg"
import { Effect, Redacted } from "effect"
import { applyStoreSchema } from "@causalog/postgres"

import { tableName } from "./Shipping.ts"

/** Where and as whom: the cluster's endpoint, the secret's login, and the CA bundle to verify against, if any. */
export interface Target {
	readonly host: string
	readonly username: string
	readonly password: string
	readonly ca?: string
}

/** Applies the store's layout on `target`; answers the table and the steps it applied. */
export const apply = (target: Target) =>
	applyStoreSchema({ tableName }).pipe(
		Effect.provide(
			PgClient.layer({
				host: target.host,
				port: 5432,
				database: "shipping",
				username: target.username,
				password: Redacted.make(target.password),
				ssl: target.ca === undefined ? { rejectUnauthorized: false } : { ca: target.ca },
			})
		),
		Effect.scoped
	)

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const [host, secretFile, caFile] = process.argv.slice(2)
	if (host === undefined || secretFile === undefined)
		throw new Error("usage: node src/schema.ts <cluster endpoint> <secret.json> [<CA bundle.pem>]")
	const secret = JSON.parse(readFileSync(secretFile, "utf8")) as { readonly username: string; readonly password: string }
	const applied = await Effect.runPromise(
		apply({
			host,
			username: secret.username,
			password: secret.password,
			...(caFile !== undefined ? { ca: readFileSync(caFile, "utf8") } : {}),
		})
	)
	console.log(`${applied.table}: layout ${applied.layout}, ${applied.applied.length} steps applied`)
}
