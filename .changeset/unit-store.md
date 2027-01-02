---
"@causalog/do": minor
"@causalog/sqlite": minor
---

The unit store: one whole causalog store on one Cloudflare Durable Object (C06).

- `UnitStore.layer(registry, { storage, epoch?, onAppended? })` builds the store of a Durable Object from its
  `ctx.storage` and needs nothing else. It provides the hub's services (`Store.Hub`: `EventStore`, its views,
  `Sequenced`, `Prunable`, the alias table, `SyncInbox`, `SyncStatus`, the device ledger and the quarantine), and no
  `SyncQueue`. It runs the SQLite store over `DurableObjectSql.layer`, each write one synchronous commit, and passes
  the conformance suite with no known gap.
- It fits the object's limits: 100 bound parameters a statement; an event whose row would be over 8 MB fails with
  `StorageRejected` naming its tag, its size and the limit, before anything is written; past 8 GB the unit logs one
  warning, once each time the object wakes; a write the full object refuses fails with `StorageRejected` naming its 10 GB, and reads still answer. Its
  event cache holds 1,000 events.
- `epoch` (default 1) is part of every position the unit issues. Raise it after a point-in-time restore: positions
  issued before are then refused with `PositionFromAnotherInstance`.
- `onAppended` runs after each commit that stored something (an append, or events a device pushed), with a
  `Wake.Signal`; one that fails or dies is logged as a warning and does not fail the write.
- `UnitStore.describe()` gives the unit's table, layout and hash without a storage, for
  `Deployment.manifest(model, { store: UnitStore.describe() })`. A unit a newer build wrote refuses to open with
  `StoreLayoutTooNew` and is left as it was.
- `@causalog/sqlite` and `causalog` become peer dependencies of `@causalog/do`.

`@causalog/sqlite`:

- On a Durable Object, the store is `UnitStore.layer` of `@causalog/do`, the one way to put a store there; it builds
  `Sqlite.layer` with `maxBoundParameters: 100` and the object's other limits.
- `Sqlite.describe(options?)`: the store's table, layout and hash without a database, for a deployment manifest.
- New options of `Sqlite.layer`: `maxRowBytes` (an event whose row is larger is refused by name before anything is
  written), `maxDatabaseBytes` (a write refused as full names it), `epoch` (part of every position),
  `onAppended` (after each commit that stored events) and `cacheCapacity` (default 10,000).
