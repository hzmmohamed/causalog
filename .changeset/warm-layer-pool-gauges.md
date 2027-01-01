---
"causalog": patch
"@causalog/projection-postgres": minor
---

The warm layer and the pool gauges.

- **`Warm.layer(model, { schema })`** keeps the warm tables of a model's `Materialize.alwaysWarm()` and
  `Materialize.warmOnActivity({ idle })` queries, and answers `Queries.run` from them when a table is at the
  frontier asked for. The `alwaysWarm` queries share one projector, which runs for as long as the layer does; each
  `warmOnActivity` query has its own, started by its first read and stopped when `idle` passes with no read. While a
  table catches up, and for a fold with no warm table (the layer logs a warning naming it), the query's other engines
  answer.
- **`PoolGauges.layer({ pool, every })`** reads a `PgClient`'s pool every `every` (5 seconds by default) and sets
  the gauges `causalog_pool_used`, `causalog_pool_pending` and `causalog_pool_acquiring`, each tagged `pool`.
- `causalog`: `Materialize`'s documentation names the layer that keeps the warm tables.
