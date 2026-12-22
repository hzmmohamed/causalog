---
"@causalog/sqlite": minor
"@causalog/postgres": minor
"@causalog/kv": minor
---

Each store package exports `layerTest`, the store for tests that `Verify.stores` and `Verify.model`'s `stores` take (TE-13): a function from a registry to a layer that builds an empty store on every build. `Sqlite.layerTest` uses an in-memory database per build and needs nothing; `Kv.layerTest` a fresh memory backing per build; `Postgres.layerTest({ tableName })` needs a `PgClient` and deletes every row of `tableName` on each build, so give it a table of its own.
