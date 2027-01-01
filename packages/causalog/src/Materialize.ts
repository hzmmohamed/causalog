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
 * Both warm policies take a freshness requirement, `freshness` (5 seconds by
 * default): how far behind the store's head the warm table may fall. The
 * host reports each warm query's lag against it, as a ratio and a health
 * (`ok` up to 1×, `late` above 1×, `stale` above 3×): `Warm.health(model)`
 * and the gauges `causalog_query_lag_ratio` and `causalog_query_health`.
 *
 * The policies are declarations here: a host keeps the warm tables with
 * `Warm.layer(model, { schema })` from `@causalog/projection-postgres`, the
 * layer that runs their projectors. Without it, or for a query whose table
 * is behind the frontier asked for, the query's other engines answer it.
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
	/** How far behind the store's head the warm table may fall; {@link DEFAULT_FRESHNESS} when absent. */
	readonly freshness?: Duration.Duration
}

/**
 * The warm table kept for as long as the host runs.
 *
 * @since 0.1.0
 * @public
 */
export interface AlwaysWarm {
	readonly _tag: "AlwaysWarm"
	/** How far behind the store's head the warm table may fall; {@link DEFAULT_FRESHNESS} when absent. */
	readonly freshness?: Duration.Duration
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
 * A warm policy's freshness requirement when none is given: 5 seconds.
 *
 * @since 0.1.0
 * @public
 */
export const DEFAULT_FRESHNESS: Duration.Duration = Duration.seconds(5)

/**
 * The freshness requirement of a warm policy: the one it was given, else {@link DEFAULT_FRESHNESS}.
 *
 * **Example** (Reading a query's freshness requirement)
 *
 * ```ts
 * import { Duration } from "effect"
 * import { Materialize } from "causalog"
 *
 * console.log(Duration.toSeconds(Materialize.freshnessOf(Materialize.alwaysWarm({ freshness: "2 seconds" })))) // 2
 * console.log(Duration.toSeconds(Materialize.freshnessOf(Materialize.warmOnActivity()))) // 5
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const freshnessOf = (policy: WarmOnActivity | AlwaysWarm): Duration.Duration => policy.freshness ?? DEFAULT_FRESHNESS

/**
 * Nothing kept ahead of a read: the query is answered by its engines, a fold cache in context included.
 *
 * **Example** (Reading a query cold, with no bound)
 *
 * ```ts
 * import { Materialize } from "causalog"
 * import { Filter, Id, Query } from "./library.js"
 *
 * const LoanHistory = Query.make("LoanHistory", {
 *   description: "Every loan of a book, however many.",
 *   params: { book: Id("BookAdded") },
 *   sources: ({ book }) => Filter.tag("BookLoaned").tracesTo(book, { via: "book" }),
 *   fold: (f) => f.list((loan) => loan.payload.day),
 *   materialize: Materialize.lazy(),
 * })
 *
 * console.log(LoanHistory.materialize) // { _tag: 'Lazy' }
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const lazy = (): Lazy => ({ _tag: "Lazy" })

/**
 * The warm table kept from the query's first read until `idle` (15 minutes by default) passes with no read, with
 * `freshness` (5 seconds by default) as how far behind the store's head it may fall.
 *
 * **Example** (Keeping a query warm while a desk is busy)
 *
 * ```ts
 * import { Duration } from "effect"
 * import { Materialize } from "causalog"
 * import { Filter, Id, Query } from "./library.js"
 *
 * const LoanCount = Query.make("LoanCount", {
 *   description: "How many times a member borrowed.",
 *   params: { member: Id("MemberRegistered") },
 *   sources: ({ member }) => Filter.tag("BookLoaned").tracesTo(member, { via: "member" }),
 *   fold: (f) => f.count(),
 *   materialize: Materialize.warmOnActivity({ idle: "30 minutes" }),
 * })
 *
 * if (LoanCount.materialize?._tag === "WarmOnActivity") console.log(Duration.toMinutes(LoanCount.materialize.idle)) // 30
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const warmOnActivity = (options?: {
	readonly idle?: Duration.Input
	readonly freshness?: Duration.Input
}): WarmOnActivity => ({
	_tag: "WarmOnActivity",
	idle: options?.idle === undefined ? DEFAULT_IDLE : Duration.fromInputUnsafe(options.idle),
	...(options?.freshness === undefined ? {} : { freshness: Duration.fromInputUnsafe(options.freshness) }),
})

/**
 * The warm table kept for as long as the host runs, with `freshness` (5 seconds by default) as how far behind the
 * store's head it may fall.
 *
 * **Example** (Keeping the catalogue's size always warm)
 *
 * ```ts
 * import { Materialize } from "causalog"
 * import { Filter, Query } from "./library.js"
 *
 * const CatalogueSize = Query.make("CatalogueSize", {
 *   description: "How many books the catalogue holds.",
 *   params: {},
 *   sources: () => Filter.tag("BookAdded"),
 *   fold: (f) => f.count(),
 *   materialize: Materialize.alwaysWarm(),
 * })
 *
 * console.log(CatalogueSize.materialize) // { _tag: 'AlwaysWarm' }
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const alwaysWarm = (options?: { readonly freshness?: Duration.Input }): AlwaysWarm =>
	options?.freshness === undefined
		? { _tag: "AlwaysWarm" }
		: { _tag: "AlwaysWarm", freshness: Duration.fromInputUnsafe(options.freshness) }
