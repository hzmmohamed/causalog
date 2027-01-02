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
  `sql.withTransaction` sends no transaction SQL: it runs inside `storage.transaction()`, and a failure discards all
  its writes. A statement the object refuses fails with a `SqlError`. A transaction inside another is not
  supported yet: it fails at once with a `SqlError` saying so, and since the store's append runs its own, so do two
  appends inside one `sql.withTransaction`. Nesting comes with the store's synchronous commit (#215).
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
