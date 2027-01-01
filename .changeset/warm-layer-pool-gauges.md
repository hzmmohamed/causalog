---
"causalog": patch
"@causalog/projection-postgres": minor
---

The warm layer and the pool gauges.

- **`Warm.layer(model, { schema })`** keeps the warm tables of a model's `Materialize.alwaysWarm()` and
  `Materialize.warmOnActivity({ idle })` queries, and answers `Queries.run` from them when a table is at the
  frontier asked for. Each warm query has its own projector, named after the query's name and fingerprint, so a query
  whose fold, sources or policy's kind change (not its `idle`) gets a new table filled from the start; the old table
  and its checkpoint stay in the schema. An `alwaysWarm` query's projector runs
  for as long as the layer does; a `warmOnActivity` one starts on the query's first read and stops when `idle` passes
  with no read. While a table catches up, and for a fold with no warm table (the layer logs a warning naming it), the
  query's other engines answer.
- **`Warm.reads`** answers `None` before the projector's setup has made its checkpoint table, where it failed with a
  storage error.
- **`PoolGauges.layer({ pool, every })`** reads a `PgClient`'s pool every `every` (5 seconds by default) and sets
  the gauges `causalog_pool_used`, `causalog_pool_pending` and `causalog_pool_acquiring`, each tagged `pool`.
- `causalog`: `Materialize`'s documentation names the layer that keeps the warm tables.
