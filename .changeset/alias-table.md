---
"causalog": minor
"@causalog/kv": minor
"@causalog/postgres": minor
"@causalog/sqlite": minor
"@causalog/sync": minor
"@causalog/testing": patch
---

History rewrites, second half (RW02, DR-24): the alias table on every store, and the alias map synced to devices.

- **`AliasTable`** (`causalog/store`), provided by every store layer: `swap(rewrite)` replaces the store's history with a rewrite's in place, in one transaction (memory, SQLite, Postgres; ordered writes on the key-value store), each new event keeping the sync state of the event it replaces, and records its aliases and the rewrite (`resolve`, `rewrites`, `aliasesOf`). `Rewrite.swap(store, plan, { id?, appliedAt? })` swaps a verified plan in; `Rewrite.follow(store, { transform, aliases }, fetch)` plans a rewrite made elsewhere from its id map.
- **`getById(old)`** answers the event that replaced `old`, with `aliasOf: old` (the answer is `Resolved<StoredEvent>`), following every rewrite that changed it.
- **Layout record:** each rewrite (id, transform, when, how many aliases) is a `rewrite:<n>` row of the SQL stores' layout record and a `meta:rewrite:<n>` key of the key-value store. New layouts: Postgres 6, SQLite 8, key-value 4 (an older build refuses a store that holds aliases with `StoreLayoutTooNew`).
- **Sync protocol 4** (`docs/spec/sync-protocol.md`): `Handshake`'s answer carries the hub's `aliasVersion`; `FetchAliases` serves its rewrites after a device's version (filtered by the hub's `receive`, `ReceiveVia` gains `"FetchAliases"`); the `Hub` port gains `fetchAliases`. Version 2 leaves the window (`MINIMUM_PROTOCOL_VERSION` is 3), with its `SubmitBatch` adapter (`SubmitBatchRequestV2Schema`, `SubmitBatchPayloadSchema`, `fromVersion2Request`, `WireChainV2Schema`, `fromVersion2` are gone).
- **`Rewrites.follow`** (`@causalog/sync/device`): run before a session's push and pull, it applies the hub's rewrites the device lacks, by its own plan when the transform is registered with it (`transforms`) and by the hub's events otherwise; the device's pending events below a rewritten one are rewritten and pushed under their new ids.

**Migrating:** a custom `Hub` implementation adds `fetchAliases`; a custom store layer built with `storeLayer` adds `aliasTable` to its instance.
