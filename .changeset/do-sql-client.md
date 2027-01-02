---
"@causalog/do": minor
---

`DurableObjectSql.layer({ storage })`: a `SqlClient` over a Durable Object's SQL storage (C03), built on
`@effect/sql-sqlite-do` 4.2.1, now a dependency. `effect` becomes a peer dependency.

- The SQLite store runs on it unchanged: `Sqlite.layerDurableObject(registry)` of `@causalog/sqlite` over
  `DurableObjectSql.layer({ storage: ctx.storage })`. It passes the whole conformance suite on the Node shim of
  `@causalog/do/testing`.
- `sql.withTransaction` sends no `BEGIN`, `SAVEPOINT` or `COMMIT`, which the object refuses: it runs inside
  `storage.transaction()`, keeps what the effect wrote when it succeeds, and discards all of it when it fails, the
  failure coming out as it went in.
- A transaction inside another is not supported yet: a `sql.withTransaction` called inside an open one fails at once
  with a `SqlError` saying so, rather than hanging. The store's append runs its own transaction, so two appends
  inside one `sql.withTransaction` fail this way. Nesting comes with the store's synchronous commit (#215).
- A statement the object refuses (more than 100 bound parameters, a value over 8 MiB) fails with a `SqlError`, and the
  client answers the next statement; through the store, such an append fails with `StorageRejected` and stores
  nothing of its chain.
