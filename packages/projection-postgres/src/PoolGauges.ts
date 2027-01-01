/**
 * The pool gauges: how busy a `PgClient`'s connection pool is, as three gauges a metrics exporter reads. Each is
 * tagged `pool` with the name the host gives the pool, so a process with several pools (the store's, the
 * projectors') tells them apart.
 *
 * - `causalog_pool_used`: connections lent out, running a query or holding a transaction.
 * - `causalog_pool_pending`: callers waiting for a connection.
 * - `causalog_pool_acquiring`: connections being opened.
 *
 * A pending count above zero for long means the pool is too small for the work, or a transaction is held open.
 *
 * @module
 *
 * @since 0.1.0
 * @public
 */
import { Duration, Effect, Layer, Metric, Schedule } from "effect"

import type { PgClient } from "@effect/sql-pg"

/**
 * The `PgClient` service, loaded as the layer is built: the root entry does not load `@effect/sql-pg` (an optional
 * peer) for it.
 */
const Client = Effect.gen(function* () {
	const pg = yield* Effect.promise(() => import("@effect/sql-pg"))
	return yield* pg.PgClient.PgClient
})

const used = Metric.gauge("causalog_pool_used", { description: "Connections of the pool lent out" })
const pending = Metric.gauge("causalog_pool_pending", { description: "Callers waiting for a connection of the pool" })
const acquiring = Metric.gauge("causalog_pool_acquiring", { description: "Connections of the pool being opened" })

/** How often the gauges read the pool when no `every` is given. */
const DEFAULT_EVERY: Duration.Duration = Duration.seconds(5)

/**
 * What {@link layer} measures, and how often.
 *
 * @since 0.1.0
 * @public
 */
export interface Options {
	/** The pool's name: the value of each gauge's `pool` tag. */
	readonly pool: string
	/** How often the pool is read (5 seconds by default). */
	readonly every?: Duration.Input
}

/**
 * Reads the pool of the `PgClient` it is given every `every`, and sets `causalog_pool_used`,
 * `causalog_pool_pending` and `causalog_pool_acquiring`, tagged `pool`. It provides nothing: build it beside the
 * client, once per pool. It reads the pool once as it starts, and stops with its scope.
 *
 * **Example** (Measuring the store's pool and the projectors' pool apart)
 *
 * ```ts
 * import { PgClient } from "@effect/sql-pg"
 * import { Config, Layer } from "effect"
 * import { PoolGauges } from "@causalog/projection-postgres"
 *
 * const url = Config.Redacted("DATABASE_URL")
 *
 * // Each pool with its own gauges: `causalog_pool_used{pool="events"}`, `causalog_pool_used{pool="projections"}`, …
 * export const Events = PoolGauges.layer({ pool: "events" }).pipe(
 *   Layer.provideMerge(PgClient.layerConfig({ url, maxConnections: Config.succeed(10) }))
 * )
 * export const Projections = PoolGauges.layer({ pool: "projections", every: "10 seconds" }).pipe(
 *   Layer.provideMerge(PgClient.layerConfig({ url, maxConnections: Config.succeed(4) }))
 * )
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const layer = (options: Options): Layer.Layer<never, never, PgClient.PgClient> =>
	Layer.effectDiscard(
		Effect.gen(function* () {
			const client = yield* Client
			const tags = { pool: options.pool }
			const gauges = {
				used: Metric.withAttributes(used, tags),
				pending: Metric.withAttributes(pending, tags),
				acquiring: Metric.withAttributes(acquiring, tags),
			}
			const read = Effect.flatMap(client.poolStats, (stats) =>
				Effect.all(
					[
						Metric.update(gauges.used, stats.used),
						Metric.update(gauges.pending, stats.pending),
						Metric.update(gauges.acquiring, stats.acquiring),
					],
					{ discard: true }
				)
			)
			yield* read
			yield* Effect.forkScoped(
				Effect.repeat(read, Schedule.spaced(Duration.fromInputUnsafe(options.every ?? DEFAULT_EVERY)))
			)
		})
	)
