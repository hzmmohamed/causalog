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
 * The policies are declarations here: the runner that keeps a query's warm
 * table (a host's layer over the projector runtime) arrives with T45 (#201).
 * Until then every query is answered by its other engines.
 *
 * A policy lifts the query's `bound`: without one, `run` refuses a query
 * whose sources select more events than its bound up to the frontier with
 * `QueryBoundExceeded`. The policy is part of the query's fingerprint
 * (`Deployment.queryFingerprint`, DR-76), so changing it is a visible change
 * in the deployment manifest. A query whose fold is not a reducer (a `list`
 * of a function, a `reduce`) has no warm table: the other engines answer it.
 *
 * @module
 *
 * @since 0.1.0
 * @public
 */
import { Duration } from "effect"

/**
 * Nothing kept ahead of a read; a fold cache in context keeps the state between reads.
 *
 * @since 0.1.0
 * @public
 */
export interface Lazy {
	readonly _tag: "Lazy"
}

/**
 * The warm table kept from the first read until `idle` passes with no read.
 *
 * @since 0.1.0
 * @public
 */
export interface WarmOnActivity {
	readonly _tag: "WarmOnActivity"
	/** How long with no read before the query's projector stops. */
	readonly idle: Duration.Duration
}

/**
 * The warm table kept for as long as the host runs.
 *
 * @since 0.1.0
 * @public
 */
export interface AlwaysWarm {
	readonly _tag: "AlwaysWarm"
}

/**
 * A query's materialisation policy.
 *
 * @since 0.1.0
 * @public
 */
export type Policy = Lazy | WarmOnActivity | AlwaysWarm

/**
 * `warmOnActivity`'s idle time when none is given.
 *
 * @since 0.1.0
 * @public
 */
export const DEFAULT_IDLE: Duration.Duration = Duration.minutes(15)

/**
 * Nothing kept ahead of a read: the query is answered by its engines, a fold cache in context included.
 *
 * @since 0.1.0
 * @public
 */
export const lazy = (): Lazy => ({ _tag: "Lazy" })

/**
 * The warm table kept from the query's first read until `idle` (15 minutes by default) passes with no read.
 *
 * @since 0.1.0
 * @public
 */
export const warmOnActivity = (options?: { readonly idle?: Duration.Input }): WarmOnActivity => ({
	_tag: "WarmOnActivity",
	idle: options?.idle === undefined ? DEFAULT_IDLE : Duration.fromInputUnsafe(options.idle),
})

/**
 * The warm table kept for as long as the host runs.
 *
 * @since 0.1.0
 * @public
 */
export const alwaysWarm = (): AlwaysWarm => ({ _tag: "AlwaysWarm" })
