/**
 * Materialisation policies (`docs/architecture/queries.md` §6, §11; Q07): how
 * a query's answer is kept so that `Queries.run` never waits on a cold fold.
 * A query takes one as `materialize` in `Query.make`:
 *
 *     const OpenLoans = Query.make("OpenLoans", {
 *       …,
 *       bound: { events: 10_000 },
 *       materialize: Materialize.alwaysWarm(),
 *     })
 *
 * - `lazy()`: nothing is kept ahead of a read; a `Queries.FoldCache` in
 *   context keeps the fold's state between reads (§11.1).
 * - `warmOnActivity({ idle })`: the query's warm table (`reducers.md` §5) is
 *   kept by a projector that starts on the query's first read and stops after
 *   `idle` with no read (15 minutes by default).
 * - `alwaysWarm()`: the warm table is kept for as long as the host runs.
 *
 * A host keeps the warm tables with `Materialize.layer(model, { schema })`
 * (Postgres): it runs the warm projectors the model's `alwaysWarm` and
 * `warmOnActivity` queries ask for, in `schema`, and provides what
 * `Queries.run` reads them through:
 *
 *     Queries.run(OpenLoans, { book }).pipe(
 *       Effect.provide(Materialize.layer(model, { schema: "warm" })),
 *       Effect.provide(store)
 *     )
 *
 * A policy lifts the query's `bound`: without one, `run` refuses a query
 * whose reference fold reads more events than its bound with
 * `QueryBoundExceeded`. The policy is part of the query's fingerprint
 * (`Deployment.queryFingerprint`, DR-76), so changing it is a visible change
 * in the deployment manifest. A query whose fold is not a reducer (a `list`
 * of a function, a `reduce`) has no warm table: the other engines answer it.
 *
 * @module
 */
import { Duration, Effect, Layer } from "effect"

import type { SqlClient } from "effect/sql/SqlClient"
import type { EventStoreReader } from "./EventStore.js"
import type { SealedEventRegistry } from "./EventRegistry.js"
import type { Query } from "./Query.js"
import type { Sequenced } from "./StoreCapabilities.js"
import type { WarmFolds } from "./WarmFolds.js"

/** Nothing kept ahead of a read; a fold cache in context keeps the state between reads. */
export interface Lazy {
	readonly _tag: "Lazy"
}

/** The warm table kept from the first read until `idle` passes with no read. */
export interface WarmOnActivity {
	readonly _tag: "WarmOnActivity"
	/** How long with no read before the query's projector stops. */
	readonly idle: Duration.Duration
}

/** The warm table kept for as long as the host runs. */
export interface AlwaysWarm {
	readonly _tag: "AlwaysWarm"
}

/** A query's materialisation policy. */
export type Policy = Lazy | WarmOnActivity | AlwaysWarm

/** `warmOnActivity`'s idle time when none is given. */
export const DEFAULT_IDLE: Duration.Duration = Duration.minutes(15)

/** Nothing kept ahead of a read: the query is answered by its engines, a fold cache in context included. */
export const lazy = (): Lazy => ({ _tag: "Lazy" })

/** The warm table kept from the query's first read until `idle` (15 minutes by default) passes with no read. */
export const warmOnActivity = (options?: { readonly idle?: Duration.Input }): WarmOnActivity => ({
	_tag: "WarmOnActivity",
	idle: options?.idle === undefined ? DEFAULT_IDLE : Duration.fromInputUnsafe(options.idle),
})

/** The warm table kept for as long as the host runs. */
export const alwaysWarm = (): AlwaysWarm => ({ _tag: "AlwaysWarm" })

/** Options of {@link layer}. */
export interface LayerOptions {
	/** The schema the warm tables and their checkpoints live in. */
	readonly schema: string
}

/**
 * Keeps the warm tables of `model`'s `alwaysWarm` and `warmOnActivity`
 * queries in `schema`, for as long as the layer's scope (Q07-3): one warm
 * projector for the `alwaysWarm` queries, run under the projector runtime from
 * when the layer is built; one per `warmOnActivity` query, started by its
 * first read and stopped once its `idle` time passes with no read. It
 * provides the warm reads `Queries.run` consults first: a query is answered
 * from its table when the table is exactly at the frontier, and by its other
 * engines otherwise, so a read never waits for a projector. A query whose
 * fold is not a reducer has no warm table.
 *
 * Needs the store (`EventStoreReader`, `Sequenced`) and its SQL client: a
 * Postgres store. The projector runtime is loaded when the layer is built,
 * never by `import "causalog"`.
 */
export const layer = (
	model: {
		readonly registry: SealedEventRegistry
		// eslint-disable-next-line @typescript-eslint/no-explicit-any -- any query of the model (`AnyQuery`, named without `QueryRegistry`, which the declaration bundler cannot share with `causalog/store`)
		readonly queries: ReadonlyArray<Query<string, any, any, any>>
	},
	options: LayerOptions
): Layer.Layer<WarmFolds, never, SqlClient | EventStoreReader | Sequenced> =>
	Layer.unwrap(
		Effect.map(
			// The one lazy edge `scripts/import-cycles.ts` allows from the root entry (T43).
			Effect.promise(() => import("./projector/Warm.js")),
			(Warm) => Warm.keep({ schema: options.schema, registry: model.registry, queries: model.queries })
		)
	)
