---
"@causalog/postgres": minor
"@causalog/kv": minor
"@causalog/alchemy": minor
"causalog": minor
"@causalog/testing": minor
"create-causalog": minor
---

Store options as layers (API G6c, #504).

- `@causalog/postgres`: the option flags that changed what a store provides or runs are layers. `Postgres.layerQueue` provides `SyncQueue` over a layout that keeps the outbound queue (`syncQueue: true`, the layout fact `trackPending` was); `Postgres.layer` provides none, even over that layout. `layout: "check"` makes `Postgres.layer` (and `layerQueue`, `layerReader`, `layerWriter`) wait for the deploy step's migration and run no DDL, where `migrate: false` did. `Postgres.layerServerless` is the store for short-lived hosts: no DDL, no backfill, no LISTEN, no poll, no layout check at start, and `subscribe` dies naming `layerServerless`. The layout steps live in the namespace over one options value (`Postgres.options`, which keeps `syncQueue: true` in its type for `layerQueue`): `Postgres.migrate(options, { backfill? })`, `Postgres.layout(options)` and `Postgres.describe(options)`, with their types `Postgres.Migrated`, `Postgres.StoredLayout`, `Postgres.Layout` and `Postgres.LayoutOptions`. `Postgres.readerLayer` and `writerLayer` are `layerReader` and `layerWriter`. The layout a store creates and the DDL hash `describe` gives are those `postgresStoreSchema` gave, so no deployed store's manifest or stamp moves. `onAppended` already received a `Wake.Signal` with its position (PG-6).
- `@causalog/kv`: the option `store` is `backing`, of the type `Kv.Backing`, and the memory backing is `Kv.Backing.memory()`. The call metrics `onMetric` receives are `Kv.Metrics.Metric` (with `Kv.Metrics.Op`), labelled by `Kv.Metrics.withLabel(label)`, `Kv.Metrics.UNLABELLED` without one. The stored keys do not move.
- `@causalog/alchemy`: `Causalog.StoreSchema` applies the layout with `Postgres.migrate` and describes it with `Postgres.describe`; its `store` option is a `Postgres.LayoutOptions`, whose queue flag is `syncQueue` (the resource's stored `options` prop names it so; a stack deployed with `trackPending` plans one update, which applies nothing). The Worker's and the Lambda's `layerPostgres` build `Postgres.layerServerless`.
- `causalog`, `@causalog/testing`, `create-causalog`: the docs of `StoreLayoutNotMigrated`, the error catalogue, `SyncQueue`, `Wake`, `Deployment.manifest`, the conformance suite and the template's SQLite gate name the new layers and steps.

**Migrating:**

- `applyStoreSchema(options)` → `Postgres.migrate(options)`; `readStoreSchema(options)` → `Postgres.layout(options)`; `postgresStoreSchema(options)` → `Postgres.describe(options)`.
- The types: `AppliedStoreSchema` → `Postgres.Migrated`, `StoredStoreSchema` → `Postgres.StoredLayout`, `PostgresStoreSchema` → `Postgres.Layout`, `PostgresStoreSchemaOptions` → `Postgres.LayoutOptions`.
- `Postgres.layer(registry, { trackPending: true })` → `Postgres.layerQueue(registry, { syncQueue: true })` (or `Postgres.options({ …, syncQueue: true })` shared with `Postgres.migrate`); `trackPending` given to `postgresStoreSchema` or `Causalog.StoreSchema`'s `store` → `syncQueue`.
- `Postgres.layer(registry, { migrate: false })` → `Postgres.layer(registry, { layout: "check" })`.
- `Postgres.layer(registry, { live: false })` → `Postgres.layerServerless(registry)`; `{ live: false, migrate: true }` → `yield* Postgres.migrate(options)` in the deploy step, then `Postgres.layerServerless(registry, options)`.
- `backfillBacklinkMigrations: true` with `live: false, migrate: true` → `Postgres.migrate(options, { backfill: registry })`; `backfillBacklinkMigrations: false` on a migrating layer → `layout: "check"` after `Postgres.migrate`. `Postgres.layer` still backfills in the background as it migrates.
- `Postgres.readerLayer` → `Postgres.layerReader`; `Postgres.writerLayer` → `Postgres.layerWriter`.
- `Kv.layer(registry, { store: ListenableKeyValueStore.memory() })` → `Kv.layer(registry, { backing: Kv.Backing.memory() })`; the type `ListenableKeyValueStore` → `Kv.Backing`.
- `withStoreCallLabel(label)` → `Kv.Metrics.withLabel(label)`; `KvStoreMetric` → `Kv.Metrics.Metric`; `KvStoreOp` → `Kv.Metrics.Op`. `StoreCallLabel` leaves the root.
