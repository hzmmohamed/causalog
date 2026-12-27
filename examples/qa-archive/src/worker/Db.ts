/**
 * The archive's database, as Alchemy resources. Deployed, it is a Neon Postgres: `alchemy deploy` reads its
 * connection string from `GES_DATABASE_URL`. `alchemy dev` connects to compose.yaml's Postgres 16 at the repository
 * root. The Worker reads no environment variable for it: it reaches the database through the Hyperdrive binding.
 */
import * as Cloudflare from "@alchemy.run/cloudflare"
import { Redacted } from "effect"

/** compose.yaml's Postgres 16. */
const local = {
	scheme: "postgres",
	host: "localhost",
	port: 5416,
	database: "ges",
	user: "postgres",
	password: Redacted.make("password"),
} as const

/** compose.yaml's Postgres 16, as a connection string. */
export const devUrl = "postgres://postgres:password@localhost:5416/ges"

/** The deployed database's connection string, read on the deploying machine only (the Worker has no `process`). */
export const databaseUrl: string | undefined = (
	globalThis as { readonly process?: { readonly env: Record<string, string | undefined> } }
).process?.env["GES_DATABASE_URL"]

/** A Postgres connection string as Hyperdrive's origin. */
const originOf = (url: string) => {
	const parsed = new URL(url)
	return {
		scheme: "postgres",
		host: parsed.hostname,
		port: parsed.port === "" ? 5432 : Number(parsed.port),
		database: decodeURIComponent(parsed.pathname.slice(1)),
		user: decodeURIComponent(parsed.username),
		password: Redacted.make(decodeURIComponent(parsed.password)),
	} as const
}

export const QaDb = Cloudflare.Hyperdrive.Connection("QaDb", {
	origin: databaseUrl === undefined ? local : originOf(databaseUrl),
	// No query cache: Hyperdrive caches reads outside a transaction for 60 s by default, and an import running
	// meanwhile would show on the pages a minute late.
	caching: { disabled: true },
	dev: { ...local, sslmode: "disable" },
})
