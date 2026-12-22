import { randomBytes } from "node:crypto"
import { createRequire } from "node:module"
import { SqlClient } from "effect/sql"
import { PgClient } from "@effect/sql-pg"
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest"
import { DateTime, Deferred, Effect, Exit, Fiber, Layer, Queue, Redacted, Result, Schema as S, Stream } from "effect"

import { DraftEventChain } from "../../../causalog/src/DraftEventChain.js"
import { hashEvent } from "../../../causalog/src/EventHash.js"
import * as Registry from "../../../causalog/src/Registry.js"
import { EventStore } from "../../../causalog/src/EventStore.js"
import { Postgres } from "../index.js"
import { listenTarget } from "../LiveDelivery.js"
import { makeLineageEventFilter } from "../../../causalog/src/LineageEventFilter.js"
import { describePg, fileDatabase, pgUrl, TestSqlLayer } from "./postgresFixtures.js"
import { runDatabasePrefix, runVariable } from "./runDatabases.js"

import type { Duration, Scope } from "effect"

const table = "live_delivery_events"

/** A login and the location fixes under it (the conformance suite's subscription registry). */
const subscribeRegistry = Registry.define({
	Test: {
		Login: { payload: { device: S.String }, oneFactPer: ["device"] },
		Fix: { payload: { n: S.Number }, backlinks: { login: "Login" }, oneFactPer: ["n", "login"] },
	},
})
const T0 = 1_700_000_000_000
const logins = makeLineageEventFilter(subscribeRegistry, "Login", {
	lineage: {},
})

const storeLayer = (
	options: {
		readonly livePollInterval: Duration.Input
		readonly gapTimeout: Duration.Input
	},
	client: Layer.Layer<SqlClient.SqlClient | PgClient.PgClient, unknown> = TestSqlLayer
) =>
	Postgres.layer(subscribeRegistry, { tableName: table, ...options }).pipe(
		Layer.provideMerge(client),
		Layer.tap((context) =>
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient
				yield* sql`DELETE FROM ${sql(table)}`
			}).pipe(Effect.provide(context), Effect.orDie)
		)
	)

let clock = 0
const nextOccurredAt = () => DateTime.makeUnsafe(T0 + ++clock * 1_000)

/** A Login written through the store: advisory lock, NOTIFY. */
const appendLogin = (device: string) =>
	Effect.flatMap(EventStore, (store) =>
		store.append(
			DraftEventChain.create(subscribeRegistry).add("login", {
				tag: "Login",
				payload: { device },
				backlinks: {},
				occurredAt: nextOccurredAt(),
			})
		)
	)

/** A Login inserted directly: no advisory lock, so it can commit out of order. */
const insertLogin = (device: string) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient
		const occurredAt = nextOccurredAt()
		const id = hashEvent({
			tag: "Login",
			payload: { device },
			occurredAt,
			backlinks: {},
		})
		yield* sql`
			INSERT INTO ${sql(table)} (id, tag, payload, backlinks, flat_ids, occurred_at, persisted_at, synced_at)
			VALUES (${id}, 'Login', ${JSON.stringify({ device })}::jsonb, '{}'::jsonb, '[]'::jsonb,
			        to_timestamp(${DateTime.toEpochMillis(occurredAt)} / 1000.0), now(), now())
		`
	})

/** Same, with triggers off for the transaction: its NOTIFY is lost. */
const insertLoginSilently = (device: string) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		sql.withTransaction(
			Effect.gen(function* () {
				yield* sql`SET LOCAL session_replication_role = replica`
				yield* insertLogin(device)
			})
		)
	)

/** Subscribe from now; delivered devices land in a queue. */
const watchLogins = Effect.gen(function* () {
	const store = yield* EventStore
	const stream = yield* store.subscribe(logins, { from: "now" })
	const seen = yield* Queue.unbounded<string>()
	yield* Stream.runForEach(stream, (d) =>
		Queue.offer(seen, (d.event.payload as { device: string }).device)
	).pipe(Effect.forkScoped)
	return seen
})

const takeN = (seen: Queue.Queue<string>, n: number) =>
	Effect.forEach(Array.from({ length: n }), () => Queue.take(seen)).pipe(
		Effect.timeout("3 seconds")
	)

/**
 * Inserts a Login in a transaction that stays open until `finish` is called,
 * which commits it (true) or rolls it back (false).
 */
const openWriter = (device: string) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient
		const inserted = yield* Deferred.make<void>()
		const decision = yield* Deferred.make<boolean>()
		const fiber = yield* sql
			.withTransaction(
				Effect.gen(function* () {
					yield* insertLogin(device)
					yield* Deferred.succeed(inserted, undefined)
					const commit = yield* Deferred.await(decision)
					if (!commit) return yield* Effect.fail("rollback" as const)
				})
			)
			.pipe(Effect.exit, Effect.forkScoped)
		yield* Deferred.await(inserted)
		return (commit: boolean) =>
			Deferred.succeed(decision, commit).pipe(Effect.andThen(Fiber.join(fiber)))
	})

const run = <A, E>(
	options: Parameters<typeof storeLayer>[0],
	self: Effect.Effect<A, E, EventStore | SqlClient.SqlClient | Scope.Scope>
) => self.pipe(Effect.provide(storeLayer(options)))

describePg("Postgres store: live delivery", () => {
	it.live(
		"an event whose NOTIFY is lost is delivered by the poll, and nothing after it is skipped",
		() =>
			run(
				{ livePollInterval: "200 millis", gapTimeout: "30 seconds" },
				Effect.gen(function* () {
					const seen = yield* watchLogins
					yield* insertLoginSilently("a")
					expect(yield* takeN(seen, 1)).toEqual(["a"])

					// The old delivery fetched only notified ids: "c" arrived, "b"
					// was lost for good and the checkpoint moved past it.
					yield* insertLoginSilently("b")
					yield* appendLogin("c")
					expect(yield* takeN(seen, 2)).toEqual(["b", "c"])
				})
			)
	)

	it.live("a commit out of sequence order waits for the lower number: N then N+1", () =>
		run(
			{ livePollInterval: "100 millis", gapTimeout: "60 seconds" },
			Effect.gen(function* () {
				const seen = yield* watchLogins
				const finish = yield* openWriter("n") // holds N, uncommitted
				yield* appendLogin("n+1") // N+1 commits first
				yield* Effect.sleep("1 second")
				expect(yield* Queue.size(seen)).toBe(0)

				const exit = yield* finish(true)
				expect(Exit.isSuccess(exit)).toBe(true)
				expect(yield* takeN(seen, 2)).toEqual(["n", "n+1"])
			})
		)
	)

	it.live(
		"a rolled-back number is skipped as soon as its writer ends, without waiting out the gap timeout",
		() =>
			run(
				{ livePollInterval: "100 millis", gapTimeout: "60 seconds" },
				Effect.gen(function* () {
					const seen = yield* watchLogins
					const finish = yield* openWriter("ghost")
					yield* appendLogin("after")
					yield* Effect.sleep("500 millis")
					expect(yield* Queue.size(seen)).toBe(0)

					const exit = yield* finish(false)
					expect(Exit.isFailure(exit)).toBe(true)
					expect(yield* takeN(seen, 1)).toEqual(["after"])
				})
			)
	)

	it.live("a gap whose writer never ends is skipped after the gap timeout", () =>
		run(
			{ livePollInterval: "100 millis", gapTimeout: "500 millis" },
			Effect.gen(function* () {
				const seen = yield* watchLogins
				const finish = yield* openWriter("stuck")
				yield* appendLogin("after")
				expect(yield* takeN(seen, 1)).toEqual(["after"])
				yield* finish(false)
			})
		)
	)

	// #430: the store's client given as PgClient.layer({ url, database }), not through pgLayer
	// (which moves another database into the URL). The poll is a minute, so an append that arrives
	// within takeN's 3 seconds came by NOTIFY.

	/** `GES_PG_URL` with its database replaced by `database`. */
	const urlFor = (database: string) => {
		const url = new URL(pgUrl!)
		url.pathname = `/${database}`
		return Redacted.make(url.href)
	}

	/** A store on `client`, polling once a minute: what its pool queries, and whether an append reaches a subscriber. */
	const hearsByNotify = (client: Layer.Layer<SqlClient.SqlClient | PgClient.PgClient, unknown>, device: string) =>
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient
			const [row] = yield* sql<{ db: string }>`SELECT current_database() AS db`
			const seen = yield* watchLogins
			yield* appendLogin(device)
			return { database: row!.db, delivered: yield* takeN(seen, 1) }
		}).pipe(Effect.provide(storeLayer({ livePollInterval: "1 minute", gapTimeout: "30 seconds" }, client)))

	/** A second database on the server, named for this run, so globalSetup drops it. */
	const createSecondDatabase = Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient
		const name = `${runDatabasePrefix(process.env[runVariable] ?? "adhoc")}${randomBytes(6).toString("hex")}`
		yield* sql.unsafe(`CREATE DATABASE ${name}`)
		return name
	}).pipe(Effect.provide(TestSqlLayer))

	it(
		"#430: a store on { url, database } listens on the database it queries",
		() =>
			Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						// url names the server's "postgres" database, database this file's.
						const first = yield* hearsByNotify(
							PgClient.layer({ url: urlFor("postgres"), database: fileDatabase! }),
							"url-postgres"
						)
						expect(first).toEqual({ database: fileDatabase, delivered: ["url-postgres"] })

						// url names this file's database, database a second one.
						const second = yield* createSecondDatabase
						const other = yield* hearsByNotify(
							PgClient.layer({ url: urlFor(fileDatabase!), database: second }),
							"url-file"
						)
						expect(other).toEqual({ database: second, delivered: ["url-file"] })
					})
				)
			),
		30_000
	)

	it.live(
		"#430: a store on a url alone hears its appends by NOTIFY",
		() =>
			Effect.gen(function* () {
				const alone = yield* hearsByNotify(PgClient.layer({ url: urlFor(fileDatabase!) }), "url-alone")
				expect(alone).toEqual({ database: fileDatabase, delivered: ["url-alone"] })

				const twice = yield* hearsByNotify(
					PgClient.layer({ url: urlFor(fileDatabase!), database: fileDatabase! }),
					"same-twice"
				)
				expect(twice).toEqual({ database: fileDatabase, delivered: ["same-twice"] })
			}),
		30_000
	)

	// The LISTEN connection takes each explicit option over the URL's, as the store's queries do:
	// a URL naming a closed port, a wrong role or another database, with the right one given explicitly.
	it.live(
		"a store on a url and explicit port, role or dbname hears its appends by NOTIFY",
		() =>
			Effect.gen(function* () {
				const real = new URL(urlFor(fileDatabase!).pipe(Redacted.value))
				const wrongPort = new URL(real.href)
				wrongPort.port = "1"
				const port = yield* hearsByNotify(
					PgClient.layer({ url: Redacted.make(wrongPort.href), port: Number(real.port || 5432) }),
					"explicit-port"
				)
				expect(port).toEqual({ database: fileDatabase, delivered: ["explicit-port"] })

				const wrongRole = new URL(real.href)
				wrongRole.username = "no_such_role"
				wrongRole.password = "wrong"
				const role = yield* hearsByNotify(
					PgClient.layer({
						url: Redacted.make(wrongRole.href),
						username: decodeURIComponent(real.username),
						password: Redacted.make(decodeURIComponent(real.password)),
					}),
					"explicit-role"
				)
				expect(role).toEqual({ database: fileDatabase, delivered: ["explicit-role"] })

				const dbname = new URL(urlFor("postgres").pipe(Redacted.value))
				dbname.searchParams.set("dbname", fileDatabase!)
				const byParam = yield* hearsByNotify(PgClient.layer({ url: Redacted.make(dbname.href) }), "dbname")
				expect(byParam).toEqual({ database: fileDatabase, delivered: ["dbname"] })
			}),
		30_000
	)
})

/** What `pg` connects to for a client config: its own reading, environment variables included. */
const ConnectionParameters = createRequire(import.meta.url)("pg/lib/connection-parameters.js") as new (
	config: object
) => { host: string; port: number; user: string; database: string; password?: string; ssl: unknown }

describe("the LISTEN connection's target", () => {
	// `pg` fills a missing field from these; the PgClient never reads them.
	const decoys = {
		PGHOST: "env-host",
		PGPORT: "6543",
		PGUSER: "env-user",
		PGDATABASE: "env-db",
		PGPASSWORD: "env-password",
		PGSSLMODE: "require",
	}
	const saved: Record<string, string | undefined> = {}
	beforeAll(() => {
		for (const [key, value] of Object.entries(decoys)) {
			saved[key] = process.env[key]
			process.env[key] = value
		}
	})
	afterAll(() => {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key]
			else process.env[key] = value
		}
	})

	const pgTarget = (config: PgClient.PgClientConfig) => {
		const password = config.password ? Redacted.value(config.password as Redacted.Redacted) : undefined
		const target = listenTarget(config, password)
		if (Result.isFailure(target)) return target.failure
		const p = new ConnectionParameters(target.success)
		return { host: p.host, port: p.port, user: p.user, database: p.database, password: p.password, ssl: p.ssl }
	}
	const url = (raw: string) => Redacted.make(raw)
	const base = { host: "h", port: 5432, user: "u", database: "db", password: "p", ssl: false }

	// Each row: a config, and what the PgClient's own connections resolve it to.
	const cases: ReadonlyArray<readonly [string, PgClient.PgClientConfig, unknown]> = [
		["url alone", { url: url("postgres://u:p@h:5432/db") }, base],
		["url and database", { url: url("postgres://u:p@h:5432/db"), database: "other" }, { ...base, database: "other" }],
		["url and host", { url: url("postgres://u:p@h:5432/db"), host: "elsewhere" }, { ...base, host: "elsewhere" }],
		["url and port", { url: url("postgres://u:p@h:5432/db"), port: 6000 }, { ...base, port: 6000 }],
		["url and username", { url: url("postgres://u:p@h:5432/db"), username: "v" }, { ...base, user: "v" }],
		[
			"url and password",
			{ url: url("postgres://u:p@h:5432/db"), password: Redacted.make("secret") },
			{ ...base, password: "secret" },
		],
		["url and ssl", { url: url("postgres://u:p@h:5432/db?sslmode=require"), ssl: false }, base],
		[
			"url with sslnegotiation=direct and an ssl object",
			{ url: url("postgres://u:p@h:5432/db?sslmode=require&sslnegotiation=direct"), ssl: { ca: "ca" } },
			{ ...base, ssl: { ca: "ca" } },
		],
		["url's sslmode", { url: url("postgres://u:p@h:5432/db?sslmode=verify-full") }, { ...base, ssl: true }],
		// An empty value is the default, and an explicit one beats the URL's.
		["url and an empty database", { url: url("postgres://u:p@h:5432/db"), database: "" }, { ...base, database: "u" }],
		["url's empty ?dbname=", { url: url("postgres://u:p@h:5432/db?dbname=") }, { ...base, database: "u" }],
		["url and an empty host", { url: url("postgres://u:p@h:5432/db"), host: "" }, { ...base, host: "localhost" }],
		["url's empty ?host=", { url: url("postgres://u:p@h:5432/db?host=") }, { ...base, host: "localhost" }],
		["url's ?dbname=", { url: url("postgres://u:p@h:5432/db?dbname=other") }, { ...base, database: "other" }],
		[
			"url's query parameters over its authority",
			{ url: url("postgres://u:p@h:5432/db?host=q&port=6001&user=w&password=x") },
			{ ...base, host: "q", port: 6001, user: "w", password: "x" },
		],
		[
			"a socket url and a host",
			{ url: url("postgres://u:p@%2Fvar%2Frun%2Fpostgresql/db1"), host: "elsewhere" },
			{ ...base, host: "elsewhere", database: "db1" },
		],
		["a socket url", { url: url("postgres://u:p@%2Fvar%2Frun%2Fpostgresql/db1") }, { ...base, host: "/var/run/postgresql", database: "db1" }],
		["a url without port or database", { url: url("postgres://u:p@h") }, { ...base, database: "u" }],
		[
			"a url without host, port or database",
			{ url: url("postgres:///?user=u&password=p") },
			{ ...base, host: "localhost", database: "u" },
		],
		[
			"no url",
			{ username: "u", password: Redacted.make("p") },
			{ ...base, host: "localhost", database: "u" },
		],
		[
			"a socket path",
			{ url: url("postgres://u:p@h/db"), path: "/tmp/.s.PGSQL.5433" },
			{ ...base, host: "/tmp", port: 5433 },
		],
		["a socket path pg cannot reach", { url: url("postgres://u:p@h/db"), path: "/tmp/pg.sock" }, "unsupported socket path: /tmp/pg.sock"],
	]

	for (const [name, config, expected] of cases) {
		it(name, () => {
			expect(pgTarget(config)).toEqual(expected)
		})
	}
})
