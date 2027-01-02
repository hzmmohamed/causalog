# @causalog/do

[causalog](../causalog#readme) on a Cloudflare Durable Object. It holds the port, the part of a SQLite-backed object's
`ctx.storage` that causalog calls, with the object's limits, a `SqlClient` over that storage, on which the SQLite
store runs, and a Node stand-in for the storage that tests run on.

```sh
npm install @causalog/do
```

Coding agents: read `node_modules/causalog/AGENTS.md` first (the rules of the API, a complete model, the
mistakes it prevents).

- `@causalog/do` loads no Node built-in, so a Worker bundles it. It exports the port's types
  (`DurableObjectStorage`, `SqlStorage`, `SqlStorageCursor`, `SqlStorageValue`, `DurableObjectTransaction`), which
  an object's `ctx.storage` already is, and `Limits`: 100 bound parameters and 100,000 bytes a statement, 8 MB a
  value or a row, 100 levels of expression, each with the page it comes from.
- `DurableObjectSql.layer({ storage })` is a `SqlClient` over the object's storage, built on
  `@effect/sql-sqlite-do`. `Sqlite.layerDurableObject(registry)` of `@causalog/sqlite` runs on it unchanged.
  `sql.withTransaction` sends no transaction SQL: it is one synchronous commit, its effect run to its end inside one
  `storage.transactionSync()`, so no other task of the object runs between its first statement and its last, and a
  failure discards all its writes. Every write of the store (an append, a replicated chain, a delete, a rewrite's
  swap) commits this way, and subscribers hear it once the commit has returned. A transaction inside another is a
  nested `transactionSync`: when it fails it discards only its own writes. A commit cannot wait: a step inside it
  that is not synchronous (a promise, a sleep) stops it with a defect saying so, and nothing it wrote is kept. A wait
  inside an uninterruptible region, or in a fibre started with `Effect.forkDetach`, is not stopped but left behind:
  the commit ends without it, and a statement of the client after it fails because its transaction has ended. A
  statement the object refuses fails with a `SqlError`.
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

The SQLite store on an object's storage (in a test, the shim's):

```ts example
import { Effect, Layer, Schema as S } from "effect"
import { DurableObjectSql } from "@causalog/do"
import { DurableObjectStorage } from "@causalog/do/testing"
import { Sqlite } from "@causalog/sqlite"
import { EventStore, Model, Registry } from "causalog"

const parcels = Registry.define({
  Shipping: { ParcelRegistered: { payload: { ref: S.String }, oneFactPer: ["ref"] } },
})

const storage = DurableObjectStorage.make()
const store = Sqlite.layerDurableObject(parcels).pipe(Layer.provide(DurableObjectSql.layer({ storage })))

export const registered = Effect.flatMap(EventStore, (events) =>
  events.count(Model.kit(parcels).Filter.tag("ParcelRegistered"))
).pipe(Effect.provide(store))
```

The entries' API is in `api/causalog-do.api.md`. Peer dependency: `effect`. `@causalog/sqlite` is what runs on the client.

MIT — see [LICENSE](./LICENSE).
