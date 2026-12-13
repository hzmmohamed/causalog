/**
 * The company's database, as Alchemy resources. In 0.1 the deployed origin is Neon (DEP01, PR97): `alchemy deploy`
 * reads its connection string from `GES_DATABASE_URL`, which `.github/workflows/deploy-smoke.yml` sets from the Neon
 * project it creates for the run (Alchemy ships no Neon resource at the pinned beta). `alchemy dev` connects to the
 * `dev` origin: compose.yaml's Postgres 16 at the repository root. The Worker itself reads no environment variable:
 * it reaches the database through the Hyperdrive binding Alchemy writes.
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

/** compose.yaml's Postgres 16, as a connection string (what `alchemy dev` applies the store's schema over). */
export const devUrl = "postgres://postgres:password@localhost:5416/ges"

/**
 * The deployed database's connection string, read on the deploying machine only: the Worker's bundle imports this
 * module too, and there is no `process` there (nor any variable to read).
 */
export const databaseUrl: string | undefined = (
	globalThis as { readonly process?: { readonly env: Record<string, string | undefined> } }
).process?.env["GES_DATABASE_URL"]

/** A Postgres connection string as Hyperdrive's origin (Neon's direct host, TLS required by Hyperdrive). */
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

export const CompanyDb = Cloudflare.Hyperdrive.Connection("CompanyDb", {
	origin: databaseUrl === undefined ? local : originOf(databaseUrl),
	// No query cache: Hyperdrive caches reads outside a transaction for 60 s by default, and a store's reads must
	// see its writes (DEP01's first run, PR97: a query right after a command answered the cached, older result).
	caching: { disabled: true },
	dev: { ...local, sslmode: "disable" },
})
