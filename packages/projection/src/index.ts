/**
 * `@causalog/projection`: the projector's pure half. A handler's intents (`Intent`) and how a batch of them combines
 * (`Combine`), the reference applier that runs them over in-memory tables (`ModelTable`), the freshness a projector
 * is declared with (`Freshness`) and the permits that share a pool between tiers (`TieredSemaphore`,
 * `BatchPermits`), the store range a step reads (`ReadRange`), the DDL text a declaration is written in and its parse
 * error (`Ddl`), and the error a projector that lost its lease fails with (`LeaseLost`). Nothing here reaches SQL: `@causalog/projection-postgres` runs it over Postgres.
 */
export * as BatchPermits from "./BatchPermits.js"
export * as Combine from "./Combine.js"
export * as Ddl from "./Ddl.js"
export * as Freshness from "./Freshness.js"
export * as Intent from "./Intent.js"
export * as LeaseLost from "./LeaseLost.js"
export * as ModelTable from "./internal/ModelTable.js"
export * as ReadRange from "./ReadRange.js"
export * as TieredSemaphore from "./TieredSemaphore.js"
