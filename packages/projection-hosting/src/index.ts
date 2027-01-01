/**
 * `@causalog/projection-hosting`: hosting a Postgres projector. `Backfill` sets up and fills each unit at deploy,
 * `Drain` catches its units up within a time budget, a step at a time, and `ReadFreshness` says how fresh a read is
 * and places the units that serve it.
 */
export * as Backfill from "./Backfill.js"
export * as Drain from "./Drain.js"
export * as ReadFreshness from "./ReadFreshness.js"
