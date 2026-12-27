// The Postgres Layers of a Worker and of a function take the registry first (#534, AL-6):
// `CausalogCloudflare.layerPostgres(registry, connection, options)` and `CausalogAws.layerPostgres(registry, cluster,
// options)`. The bindings are the only stand-ins, as in `WorkerPostgres.test.ts` (Hyperdrive) and
// `AwsPostgres.test.ts` (`RDS.Connect` by secret). Needs `GES_PG_URL` (skipped without it, as every Postgres suite).
import { expect, it } from "@effect/vitest"
import { Context, Effect, Layer, Redacted } from "effect"
import type { Scope } from "effect"
import { SqlClient } from "effect/sql"
import { Postgres } from "@causalog/postgres"

import * as Internal from "../internal/alchemy.js"
import { Hyperdrive, RuntimeContext } from "../internal/alchemy.js"
import { DraftEventChain } from "../../../causalog/src/DraftEventChain.js"
import type { SealedEventRegistry } from "../../../causalog/src/EventRegistry.js"
import { EventStore } from "../../../causalog/src/EventStore.js"
import { Sequenced } from "../../../causalog/src/StoreCapabilities.js"
import { Wake } from "../../../causalog/src/Wake.js"
import { stressRegistry } from "../../../causalog/src/test/fixtures.js"
import { libraryRegistry, seedLibrary } from "../../../causalog/src/test/libraryFixture.js"
import { describePg, pgLayer, pgUrl } from "../../../postgres/src/test/postgresFixtures.js"

/** The deploy step's part: the schema, applied by a migrating store on its own pool, then the table emptied. */
const migrated = (registry: SealedEventRegistry, tableName: string) =>
	Effect.gen(function* () {
		yield* Effect.scoped(Layer.build(Postgres.layer(registry, { tableName, live: false, migrate: true })))
		const sql = yield* SqlClient.SqlClient
		yield* sql`DELETE FROM ${sql(tableName)}`
	}).pipe(Effect.provide(pgLayer({ maxConnections: 1 })), Effect.orDie)

/** The three events `seedLibrary` appended, read back by id: their tags. */
const readBack = (ids: { readonly member: string; readonly book: string; readonly loan: string }) =>
	Effect.gen(function* () {
		const events = yield* EventStore
		const read = yield* Effect.forEach([ids.member, ids.book, ids.loan], (id) => events.getById(id as never))
		return read.map((event) => event.tag)
	})

// --- Cloudflare ---

/** What the Worker's `layerPostgres` returns: in the construction phase, the store's Layer for each event. */
type WorkerLayer = Effect.Effect<Layer.Layer<EventStore | Sequenced, unknown, RuntimeContext>, never, Hyperdrive.Connect>

/** The binding as `alchemy dev` emulates it: every accessor reads the local Postgres. */
const LocalHyperdrive = Layer.succeed(Hyperdrive.Connect, () => {
	const url = new URL(pgUrl ?? "postgres://unset")
	return Effect.succeed({
		raw: Effect.die("no runtime Hyperdrive object outside workerd"),
		connectionString: Effect.succeed(Redacted.make(url.toString())),
		host: Effect.succeed(url.hostname),
		port: Effect.succeed(Number(url.port || 5432)),
		user: Effect.succeed(decodeURIComponent(url.username)),
		password: Effect.succeed(Redacted.make(decodeURIComponent(url.password))),
		database: Effect.succeed(url.pathname.slice(1)),
	})
})

/** Only the stand-in binding is called with it. */
const connection = {} as Hyperdrive.Connection

// --- AWS ---

/** What the function's `layerPostgres` returns: in the construction phase, the store's Layer for each execution. */
type FunctionLayer = Effect.Effect<Layer.Layer<EventStore | Sequenced, unknown, RuntimeContext | Wake>, never, Internal.RDS.Connect>

/** The local Postgres's login, as the binding's `ConnectionInfo`. */
const info = () => {
	const url = new URL(pgUrl ?? "postgres://unset")
	return {
		host: url.hostname,
		port: Number(url.port || 5432),
		database: decodeURIComponent(url.pathname.slice(1)),
		username: decodeURIComponent(url.username),
		password: decodeURIComponent(url.password),
		ssl: false,
		url: Redacted.make(url.toString()),
	}
}

/** A stand-in for `RDS.Connect` by secret: the same login on each call; `calls` counts the calls. */
const bySecret = () => {
	const state = { calls: 0 }
	const service = (_resource: unknown, _options: unknown) =>
		Effect.succeed(Effect.sync(() => ((state.calls += 1), info())))
	return { state, binding: Layer.succeed(Internal.RDS.Connect, service as never) }
}

/** Only the stand-in binding is called with it. */
const cluster = {} as never

describePg("layerPostgres", () => {
	it.effect.fails("#534: a Worker's Postgres Layer takes the registry first", () =>
		Effect.gen(function* () {
			const CausalogCloudflare = yield* Effect.promise(() => import("../Cloudflare.js"))
			expect(Object.keys(CausalogCloudflare)).toContain("layerPostgres")
			expect(Object.keys(CausalogCloudflare)).not.toContain("postgres")

			// The library's registry: seeded, then read back by id.
			const tableName = "worker_layer_postgres_events"
			yield* migrated(libraryRegistry, tableName)
			// @ts-expect-error #534: not built yet
			const layer: WorkerLayer = CausalogCloudflare.layerPostgres(libraryRegistry, connection, { tableName })
			const store = Layer.unwrap(layer).pipe(Layer.provide(LocalHyperdrive), Layer.provide(RuntimeContext.phantom))
			const tags = yield* Effect.flatMap(seedLibrary, readBack).pipe(Effect.provide(store), Effect.scoped)
			expect(tags).toEqual(["MemberRegistered", "BookAdded", "BookLoaned"])

			// Another registry, read from the first argument: one Organization event.
			const stressTable = "worker_layer_postgres_stress_events"
			yield* migrated(stressRegistry, stressTable)
			// @ts-expect-error #534: not built yet
			const stressLayer: WorkerLayer = CausalogCloudflare.layerPostgres(stressRegistry, connection, { tableName: stressTable })
			const stressStore = Layer.unwrap(stressLayer).pipe(Layer.provide(LocalHyperdrive), Layer.provide(RuntimeContext.phantom))
			const { appended, head } = yield* Effect.gen(function* () {
				const context = yield* Layer.build(stressStore)
				const { appended } = yield* Context.get(context, EventStore).append(
					DraftEventChain.make(stressRegistry).add("org", { tag: "Organization", payload: {}, backlinks: {} })
				)
				return { appended, head: yield* Context.get(context, Sequenced).head.current }
			}).pipe(Effect.scoped)
			expect(appended).toHaveLength(1)
			expect(head).toBeGreaterThan(0)
		})
	)

	it.effect.fails("#534: a function's Postgres Layer takes the registry first", () =>
		Effect.gen(function* () {
			const CausalogAws = yield* Effect.promise(() => import("../Aws.js"))
			expect(Object.keys(CausalogAws)).toEqual(expect.arrayContaining(["layerPostgres", "wake", "wakeQueues", "fromSqs"]))
			expect(Object.keys(CausalogAws)).not.toContain("postgres")

			/** One execution: the Layer provided to one handler's effect. */
			const execution =
				(store: Layer.Layer<EventStore, unknown, RuntimeContext | Wake>) =>
				<A, E>(effect: Effect.Effect<A, E, EventStore | Scope.Scope>) =>
					effect.pipe(Effect.provide(store), Effect.provide(Layer.mergeAll(Wake.layerNone, RuntimeContext.phantom)), Effect.scoped)

			// One execution seeds the library and reads it back.
			const tableName = "aws_layer_postgres_events"
			yield* migrated(libraryRegistry, tableName)
			const first = bySecret()
			// @ts-expect-error #534: not built yet
			const built: FunctionLayer = CausalogAws.layerPostgres(libraryRegistry, cluster, { tableName })
			// The construction phase: bind the cluster once and keep the store's Layer.
			const store = yield* built.pipe(Effect.provide(Layer.mergeAll(first.binding, Wake.layerNone)))
			expect(yield* execution(store)(Effect.flatMap(seedLibrary, readBack))).toEqual(["MemberRegistered", "BookAdded", "BookLoaned"])

			// Another table: a second execution reads the first's events back, and the binding is asked once per execution.
			const secondTable = "aws_layer_postgres_second_events"
			yield* migrated(libraryRegistry, secondTable)
			const second = bySecret()
			// @ts-expect-error #534: not built yet
			const builtAgain: FunctionLayer = CausalogAws.layerPostgres(libraryRegistry, cluster, { tableName: secondTable })
			const again = yield* builtAgain.pipe(Effect.provide(Layer.mergeAll(second.binding, Wake.layerNone)))
			const ids = yield* execution(again)(seedLibrary)
			expect(yield* execution(again)(readBack(ids))).toEqual(["MemberRegistered", "BookAdded", "BookLoaned"])
			expect(second.state.calls, "the binding is asked once per execution").toBe(2)
		})
	)
})
