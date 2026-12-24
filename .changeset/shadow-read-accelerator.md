---
"causalog": minor
"@causalog/sqlite": patch
"@causalog/postgres": patch
---

The shadow read and a query's own SQL accelerator (Q07, second half). `Queries.shadow()` is a layer for tests: under it `Queries.run` answers by its engine (a reducer's SQL, a query's accelerator, a fold cache or a warm table) and by the reference fold at the same frontier, and dies with the defect `ShadowReadDiffered` (its `query`, `engine`, `answer` and `reference`) when they differ. Without the layer `run` reads once, as before. A `list` or `reduce` query can declare `accelerate: Accelerate.sql((ctx) => effect)` in `Query.make`: on Postgres and SQLite `run` answers by it, with the store's `SqlClient` in its context and `ctx` naming the store's `dialect`, events `table`, the run's `params` and its frontier `upTo`; on other stores, and with `{ explain: true }`, the fold answers. `Accelerate` and `ShadowReadDiffered` are on the root. The SQLite and Postgres stores' `ReducerSql` now names its dialect, table and client.
