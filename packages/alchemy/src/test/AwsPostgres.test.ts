// #208 (L05b): the Postgres store on an AWS function, through `CausalogAws.postgres`'s Layer. The RDS.Connect binding
// is the only stand-in (L05b-2): its `ConnectionInfo` reads the local Postgres (`GES_PG_URL`), as
// `WorkerPostgres.test.ts` stands in Hyperdrive. By secret it hands back the same login each time; by IAM token it
// mints a new password on each call, as the binding's runtime half does per execution. The run in an AWS account is
// the owner's check, outside these tests. Needs `GES_PG_URL` (skipped without it, as every Postgres suite).
//
// `@causalog/alchemy/Aws` is loaded as `import(/* @vite-ignore */ specifier)` (batch 2's N5): vite resolves a literal
// import when it transforms the file, so an entry that does not exist yet would fail the whole file.
import { expect, expectTypeOf, it } from "@effect/vitest"
import { Cause, Effect, Exit, Layer, Redacted } from "effect"
import type { Scope } from "effect"
import type { PgClient } from "@effect/sql-pg"
import { SqlClient } from "effect/sql"
import { Postgres } from "@causalog/postgres"

import * as Internal from "../internal/alchemy.js"
import { RuntimeContext } from "../internal/alchemy.js"
import { EventStore } from "../../../causalog/src/EventStore.js"
import { makeLineageEventFilter } from "../../../causalog/src/LineageEventFilter.js"
import { Sequenced } from "../../../causalog/src/StoreCapabilities.js"
import { Wake } from "../../../causalog/src/Wake.js"
import { libraryRegistry, seedLibrary } from "../../../causalog/src/test/libraryFixture.js"
import { describePg, pgLayer, pgUrl } from "../../../postgres/src/test/postgresFixtures.js"

/** The entry under test, named by a variable so vite leaves the import to run time. */
const awsEntry = "../Aws.js"

/**
 * A checkpoint on a value the entry returns. Until `../Aws.js` exists the entry is `any` (its import is marked), and
 * the explicit type keeps the test's own types; once it exists, the entry's value must be assignable to it.
 */
const typed =
	<A, E = unknown, R = never>() =>
	(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
		effect

/** The services an execution reads from the store's Layer. */
type StoreServices = EventStore | Sequenced

/** The store's Layer as the construction phase keeps it: built per execution, on the function's runtime. */
type StoreLayer = Layer.Layer<StoreServices, unknown, RuntimeContext | Wake>

/** What the stand-in binding resolves on each call: `RDS.ConnectionInfo`'s fields. */
interface StandInConnectionInfo {
	readonly host: string
	readonly port: number
	readonly database?: string
	readonly username?: string
	readonly password?: string
	readonly ssl: boolean
	readonly url: Redacted.Redacted<string>
}

/** The local Postgres as `user` with `password`, as the binding's `ConnectionInfo`. */
const infoFor = (user: string, password: string): StandInConnectionInfo => {
	const url = new URL(pgUrl ?? "postgres://unset")
	url.username = encodeURIComponent(user)
	url.password = encodeURIComponent(password)
	return {
		host: url.hostname,
		port: Number(url.port || 5432),
		database: decodeURIComponent(url.pathname.slice(1)),
		username: user,
		password,
		ssl: false,
		url: Redacted.make(url.toString()),
	}
}

/**
 * A stand-in for `RDS.Connect`'s service: binding it returns the runtime effect that resolves a `ConnectionInfo`,
 * and `calls` counts how often that effect ran (once per execution, as the binding's runtime half does).
 */
const standInConnect = (resolve: (call: number) => Effect.Effect<StandInConnectionInfo>) => {
	const state = { calls: 0 }
	const service = (_resource: unknown, _options: unknown) =>
		Effect.succeed(
			Effect.suspend(() => {
				state.calls += 1
				return resolve(state.calls)
			})
		)
	return { state, service }
}

/** By secret: the same login on every call, the one `GES_PG_URL` names. */
const bySecret = () => {
	const url = new URL(pgUrl ?? "postgres://unset")
	return standInConnect(() =>
		Effect.succeed(infoFor(decodeURIComponent(url.username), decodeURIComponent(url.password)))
	)
}

/** The role the IAM stand-in logs in as. */
const iamRole = "causalog_aws_iam_test"

/** Runs `effect` on its own admin connection (the one `GES_PG_URL` names). */
const asAdmin = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient | PgClient.PgClient>) =>
	effect.pipe(Effect.provide(pgLayer({ maxConnections: 1 })), Effect.orDie)

/**
 * By IAM token: each call mints a new password (`iam-token-<n>`) and sets it on the role, so only a pool opened with
 * that call's `ConnectionInfo` can log in; a pool that kept an earlier token is refused.
 */
const byIamToken = () =>
	standInConnect((call) => {
		const token = `iam-token-${call}-${Date.now()}`
		return asAdmin(
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient
				yield* sql.unsafe(`ALTER ROLE ${iamRole} WITH LOGIN SUPERUSER PASSWORD '${token}'`)
			})
		).pipe(Effect.as(infoFor(iamRole, token)))
	})

/** The role the IAM stand-in logs in as, created once. */
const ensureIamRole = asAdmin(
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient
		yield* sql.unsafe(
			`DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${iamRole}') THEN CREATE ROLE ${iamRole} LOGIN SUPERUSER; END IF; END $$`
		)
	})
)

/** The deploy step's part: the schema, applied by a migrating store on its own pool, then the table emptied. */
const migrated = (tableName: string) =>
	asAdmin(
		Effect.gen(function* () {
			yield* Effect.scoped(
				Layer.build(Postgres.layer(libraryRegistry, { tableName, live: false, migrate: true }))
			)
			const sql = yield* SqlClient.SqlClient
			yield* sql`DELETE FROM ${sql(tableName)}`
		})
	)

/** Whether `tableName` exists, read from information_schema. */
const tableExists = (tableName: string) =>
	asAdmin(
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient
			const rows = yield* sql<{ readonly n: number }>`
				SELECT count(*)::int AS n FROM information_schema.tables WHERE table_name = ${tableName}`
			return rows[0]?.n === 1
		})
	)

describePg("CausalogAws.postgres (#208)", () => {
	it.effect.fails("#208: a function appends and reads through the AWS store Layer", () =>
		Effect.gen(function* () {
			// @ts-expect-error #208: not built yet
			const CausalogAws = (yield* Effect.promise(() => import(/* @vite-ignore */ awsEntry))) as typeof import("../Aws.js")
			yield* ensureIamRole

			const cases = [
				{ auth: "secret", tableName: "aws_secret_events", connect: bySecret() },
				{ auth: "iam", tableName: "aws_iam_events", connect: byIamToken() },
			] as const
			for (const c of cases) {
				yield* migrated(c.tableName)
				// @ts-expect-error #208: not built yet
				const binding = Layer.succeed(Internal.RDS.Connect, c.connect.service)

				// The construction phase: bind the cluster once and keep the store's Layer.
				const store = yield* typed<StoreLayer>()(
					CausalogAws.postgres({} as never, { registry: libraryRegistry, tableName: c.tableName }).pipe(
						Effect.provide(Layer.mergeAll(binding, Wake.layerNone))
					)
				)
				/** One execution: the Layer provided to one handler's effect. */
				const execution = <A, E>(effect: Effect.Effect<A, E, StoreServices | Scope.Scope>) =>
					effect.pipe(
						Effect.provide(store),
						Effect.provide(Layer.mergeAll(Wake.layerNone, RuntimeContext.phantom)),
						Effect.scoped
					)

				// The first execution appends a chain of 3 events.
				const ids = yield* execution(seedLibrary)
				expect(c.connect.state.calls, `${c.auth}: the binding is asked once in the first execution`).toBe(1)
				// The second reads them by id, with their positions. By IAM token, its pool logs in with the second token
				// (the role's password is the second one now), and the server shows the role's session while it runs.
				const second = yield* execution(
					Effect.gen(function* () {
						const events = yield* EventStore
						const read = yield* Effect.forEach([ids.member, ids.book, ids.loan], (id) => events.getById(id))
						const roleSessions = yield* asAdmin(
							Effect.gen(function* () {
								const sql = yield* SqlClient.SqlClient
								const rows = yield* sql<{ readonly n: number }>`
									SELECT count(*)::int AS n FROM pg_stat_activity
									WHERE usename = ${iamRole} AND datname = current_database()`
								return rows[0]?.n ?? 0
							})
						)
						return { read, roleSessions }
					})
				)
				expect(second.read.map((event) => event.tag), c.auth).toEqual(["MemberRegistered", "BookAdded", "BookLoaned"])
				expect(second.read.map((event) => event.id), c.auth).toEqual([ids.member, ids.book, ids.loan])
				expect(new Set(second.read.map((event) => event.stored.position)).size, `${c.auth}: three distinct positions`).toBe(3)
				expect(c.connect.state.calls, `${c.auth}: the binding is asked once per execution`).toBe(2)
				if (c.auth === "iam") expect(second.roleSessions, "pg_stat_activity shows the role's session").toBeGreaterThan(0)
			}
		})
	)

	it.effect.fails("#208: the AWS store Layer neither listens nor migrates", () =>
		Effect.gen(function* () {
			// @ts-expect-error #208: not built yet
			const CausalogAws = (yield* Effect.promise(() => import(/* @vite-ignore */ awsEntry))) as typeof import("../Aws.js")
			const connect = bySecret()
			// @ts-expect-error #208: not built yet
			const binding = Layer.succeed(Internal.RDS.Connect, connect.service)
			const layerFor = (tableName: string) =>
				typed<StoreLayer>()(
					CausalogAws.postgres({} as never, { registry: libraryRegistry, tableName }).pipe(
						Effect.provide(Layer.mergeAll(binding, Wake.layerNone))
					)
				)
			const execution = <A, E>(store: StoreLayer, effect: Effect.Effect<A, E, StoreServices | Scope.Scope>) =>
				effect.pipe(
					Effect.provide(store),
					Effect.provide(Layer.mergeAll(Wake.layerNone, RuntimeContext.phantom)),
					Effect.scoped
				)

			// A table that was never migrated: no DDL runs, so the append fails and the table is still absent.
			const neverMigrated = "aws_never_migrated_events"
			// A run that did migrate it (a failed attempt) leaves the table and its schema meta behind; this run
			// starts without either.
			yield* asAdmin(
				Effect.gen(function* () {
					const sql = yield* SqlClient.SqlClient
					const left = yield* sql<{ readonly name: string }>`
						SELECT table_name AS name FROM information_schema.tables
						WHERE table_schema = 'public' AND table_name LIKE ${`${neverMigrated}%`}`
					for (const { name } of left) yield* sql`DROP TABLE IF EXISTS ${sql(name)} CASCADE`
				})
			)
			expect(yield* tableExists(neverMigrated), "precondition: no such table").toBe(false)
			const refused = yield* Effect.exit(execution(yield* layerFor(neverMigrated), seedLibrary))
			expect(Exit.isFailure(refused), "the append fails").toBe(true)
			expect(yield* tableExists(neverMigrated), "no DDL ran").toBe(false)

			// A migrated table: subscribe has the outcome it has on a Postgres store with live: false.
			const tableName = "aws_head_events"
			yield* migrated(tableName)
			const subscribe = Effect.gen(function* () {
				const events = yield* EventStore
				return yield* events.subscribe(makeLineageEventFilter(libraryRegistry, "BookAdded", { lineage: {} }))
			})
			const onAws = yield* Effect.exit(execution(yield* layerFor(tableName), subscribe))
			const onPostgres = yield* Effect.exit(
				subscribe.pipe(
					Effect.provide(Postgres.layer(libraryRegistry, { tableName, live: false })),
					Effect.provide(pgLayer({ maxConnections: 1 })),
					Effect.scoped
				)
			)
			expect(Exit.hasDies(onPostgres), "control: unavailable on Postgres.layer with live: false").toBe(true)
			expect(Exit.hasDies(onAws), "unavailable on the AWS Layer").toBe(true)
			const message = (exit: Exit.Exit<unknown, unknown>) =>
				Exit.isFailure(exit) ? String(Cause.squash(exit.cause)) : "succeeded"
			expect(message(onAws)).toBe(message(onPostgres))

			// Sequenced.head is the highest sequence number after an append of 3.
			const head = yield* execution(
				yield* layerFor(tableName),
				Effect.gen(function* () {
					yield* seedLibrary
					const sequenced = yield* Sequenced
					return yield* sequenced.head.current
				})
			)
			const stored = yield* asAdmin(
				Effect.gen(function* () {
					const sql = yield* SqlClient.SqlClient
					const rows = yield* sql<{ readonly n: number; readonly max: number }>`
						SELECT count(*)::int AS n, max(sequence_number)::int AS max FROM ${sql(tableName)}`
					return rows[0]
				})
			)
			expect(stored?.n, "three events stored").toBe(3)
			expect(head).toBe(stored?.max)

			// The options type offers neither key (checked by typecheck).
			type Options = Parameters<typeof CausalogAws.postgres>[1]
			expectTypeOf<Extract<keyof Options, "live">>().toBeNever()
			expectTypeOf<Extract<keyof Options, "migrate">>().toBeNever()
		})
	)
})

