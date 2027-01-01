---
"causalog": minor
"@causalog/projection-postgres": minor
---

Freshness per query.

- `causalog`: **`Materialize.alwaysWarm({ freshness })`** and **`Materialize.warmOnActivity({ idle, freshness })`**
  take a freshness requirement, how far behind the store's head the warm table may fall (a `Duration.Input`; 5
  seconds, `Materialize.DEFAULT_FRESHNESS`, when left out). `Materialize.freshnessOf(policy)` reads it. A given
  requirement is part of the query's fingerprint (`Deployment.queryFingerprint`), so setting one gives the query a
  new warm table; a policy given none keeps its fingerprint.
- `@causalog/projection-postgres`: **`Warm.health(model)`** gives each warm query the `Warm.layer` keeps its lag (the
  time since the oldest event past its table's checkpoint was appended, 0 at the head), its requirement, their ratio
  and a health: `ok` up to 1×, `late` above 1×, `stale` above 3×. The layer now also provides `Warm.WarmHealth`, and
  sets the same reading every second as the gauges `causalog_query_lag_ratio` and `causalog_query_health` (0 ok, 1
  late, 2 stale), tagged `query`. Lazy queries and queries with no policy do not report.
