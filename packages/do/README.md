# @causalog/do

[causalog](../causalog#readme) on a Cloudflare Durable Object. Today it holds the port, the part of a SQLite-backed
object's `ctx.storage` that causalog calls, with the object's limits, and a Node stand-in for the storage that tests
run on. The store on the object builds on them.

```sh
npm install @causalog/do
```

Coding agents: read `node_modules/causalog/AGENTS.md` first (the rules of the API, a complete model, the
mistakes it prevents).

- `@causalog/do` loads no Node built-in, so a Worker bundles it. It exports the port's types
  (`DurableObjectStorage`, `SqlStorage`, `SqlStorageCursor`, `SqlStorageValue`, `DurableObjectTransaction`), which
  an object's `ctx.storage` already is, and `Limits`: 100 bound parameters and 100,000 bytes a statement, 8 MB a
  value or a row, 100 levels of expression, each with the page it comes from.
- `@causalog/do/testing` is Node only. `DurableObjectStorage.make()` gives that storage over `node:sqlite`, in
  memory or in a file (`make({ filename })`), and refuses what the object refuses: `BEGIN`, `COMMIT`, `ROLLBACK` and
  `SAVEPOINT` (a transaction is `transactionSync` or `transaction`), and a statement, a value or a row over a limit.
  It is storage only: no alarms, sockets or key-value API.

```ts example
import { DurableObjectStorage } from "@causalog/do/testing"

const storage = DurableObjectStorage.make()
storage.sql.exec("CREATE TABLE parcels (id TEXT PRIMARY KEY, weight REAL)")
storage.transactionSync(() => {
  storage.sql.exec("INSERT INTO parcels VALUES (?, ?)", "p1", 2.5)
})
export const weight = storage.sql.exec<{ weight: number }>("SELECT weight FROM parcels").one().weight
storage.close()
```

The entries' API is in `api/causalog-do.api.md`. No peer dependencies.

MIT — see [LICENSE](./LICENSE).
