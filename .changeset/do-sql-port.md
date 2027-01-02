---
"@causalog/do": minor
---

A new package, `@causalog/do`: causalog on a Cloudflare Durable Object (C02, DR-32). This release holds the SQL port
and a Node shim for tests; the store on the object builds on them.

- **`@causalog/do`** loads no Node built-in, so a Worker bundles it. Its types (`DurableObjectStorage`, `SqlStorage`,
  `SqlStorageCursor`, `SqlStorageValue`, `DurableObjectTransaction`) are the part of a SQLite-backed object's
  `ctx.storage` that causalog calls, in the platform's own shape. `Limits` gives the object's limits, each with its
  source: 100 bound parameters, 100,000 bytes a statement, 8 MB a value or a row, expressions 100 levels deep.
- **`@causalog/do/testing`** is for Node only. `DurableObjectStorage.make({ filename? })` gives that storage over
  `node:sqlite`, synchronous, with `close()`. It refuses what the object refuses: `BEGIN`, `COMMIT`, `ROLLBACK`,
  `SAVEPOINT` (a transaction is `transactionSync` or `transaction`), more than 100 bound parameters, and a statement,
  a value or a row over its limit. `transactionSync` nests, and given an async function it commits what ran before
  the first `await`, as `workerd` does.
