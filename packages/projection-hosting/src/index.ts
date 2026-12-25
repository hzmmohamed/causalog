/**
 * `@causalog/projection-hosting`: hosting a Postgres projector. `Drain` catches its units up within a time
 * budget, a step at a time, and `ReadFreshness` says how fresh a read is and places the units that serve it.
 */
export * as Drain from "./Drain.js"
export * as ReadFreshness from "./ReadFreshness.js"
