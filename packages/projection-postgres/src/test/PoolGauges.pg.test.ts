/**
 * #512 (T39-2): the pool gauges. `PoolGauges.layer({ pool, every })` reads the `PgClient`'s pool every `every` and
 * sets `causalog_pool_used`, `causalog_pool_pending` and `causalog_pool_acquiring`, each tagged with `pool`. Two pools
 * are measured at once, so a gauge cannot ignore its tag. Runs with `GES_PG_URL` set.
 */
import { expect, it } from "@effect/vitest"
import { SqlClient } from "effect/sql"
import { Context, Deferred, Effect, Fiber, Layer, Metric, Schedule } from "effect"

import { describePg, pgLayer } from "../../../postgres/src/test/postgresFixtures.js"
import * as ProjectionPostgres from "../index.js"

import type { Duration } from "effect"
import type { PgClient } from "@effect/sql-pg"

/** A pool's gauges: a layer over the `PgClient` whose pool it reads. */
type Gauges = Layer.Layer<never, unknown, PgClient.PgClient>

/** The value of gauge `name` tagged `pool`, if the registry has it. */
const gauge = (name: string, pool: string) =>
	Metric.snapshot.pipe(
		Effect.map((snapshots) => {
			const found = snapshots.find((s) => s.id === name && s.attributes?.["pool"] === pool)
			return found === undefined ? undefined : Number((found.state as { readonly value: number | bigint }).value)
		})
	)

/** Waits until `check` holds of the gauges; fails with the last reading after `within`. */
const eventually = <A>(read: Effect.Effect<A>, check: (a: A) => boolean, within: Duration.Input) =>
	read.pipe(
		Effect.flatMap((a) => (check(a) ? Effect.succeed(a) : Effect.fail(a))),
		Effect.retry({ while: () => true, schedule: Schedule.spaced("25 millis") }),
		Effect.timeoutOrElse({
			duration: within,
			orElse: () => read.pipe(Effect.flatMap((a) => Effect.fail(`gauges not as expected in time: ${JSON.stringify(a)}`))),
		})
	)

const readings = Effect.all({
	eventsUsed: gauge("causalog_pool_used", "events"),
	eventsPending: gauge("causalog_pool_pending", "events"),
	eventsAcquiring: gauge("causalog_pool_acquiring", "events"),
	projectionsUsed: gauge("causalog_pool_used", "projections"),
	projectionsPending: gauge("causalog_pool_pending", "projections"),
	projectionsAcquiring: gauge("causalog_pool_acquiring", "projections"),
})

describePg("#512 the pool gauges", () => {
	it.live.fails(
		"#512: each pool's used, pending and acquiring connections are gauges",
		() =>
			Effect.gen(function* () {
				const events = yield* Layer.build(pgLayer({ maxConnections: 2, applicationName: "pool-gauges-events" }))
				const projections = yield* Layer.build(pgLayer({ maxConnections: 3, applicationName: "pool-gauges-projections" }))
				// @ts-expect-error #512: not built yet
				const eventsGauges: Gauges = ProjectionPostgres.PoolGauges.layer({ pool: "events", every: "100 millis" })
				// @ts-expect-error #512: not built yet
				const projectionsGauges: Gauges = ProjectionPostgres.PoolGauges.layer({ pool: "projections", every: "100 millis" })
				yield* Layer.build(eventsGauges).pipe(Effect.provide(events))
				yield* Layer.build(projectionsGauges).pipe(Effect.provide(projections))

				// Two transactions held open on events, and a third waiting for a connection.
				const sql = Context.get(events, SqlClient.SqlClient)
				const release = yield* Deferred.make<void>()
				const hold = sql.withTransaction(sql`SELECT 1`.pipe(Effect.andThen(Deferred.await(release))))
				const fibers = [yield* Effect.forkChild(hold), yield* Effect.forkChild(hold), yield* Effect.forkChild(hold)]

				const held = yield* eventually(
					readings,
					(r) => r.eventsUsed === 2 && r.eventsPending === 1 && r.projectionsUsed === 0,
					"2 seconds"
				)
				expect(held.eventsUsed).toBe(2)
				expect(held.eventsPending).toBe(1)
				expect(held.projectionsUsed).toBe(0)

				// The transactions end: every gauge of events reads 0.
				yield* Deferred.succeed(release, undefined)
				for (const fiber of fibers) yield* Fiber.join(fiber)
				const after = yield* eventually(
					readings,
					(r) => r.eventsUsed === 0 && r.eventsPending === 0 && r.eventsAcquiring === 0,
					"2 seconds"
				)
				expect(after.eventsUsed).toBe(0)
				expect(after.eventsPending).toBe(0)
				expect(after.eventsAcquiring).toBe(0)

				// causalog_pool_acquiring is there for both pools.
				expect(after.eventsAcquiring).toBeDefined()
				expect(after.projectionsAcquiring).toBeDefined()
			}).pipe(Effect.scoped),
		30_000
	)
})
