---
"causalog": minor
"@causalog/kv": minor
"@causalog/sqlite": minor
"@causalog/postgres": minor
"@causalog/testing": minor
---

The key-value store provides the sync ports (T31, second half). `Kv.layer` now provides `SyncQueue` and `SyncStatus` beside `SyncInbox`: `getPendingChains` (bounded by causal component, so a long backlog costs the batch), `recordSyncOutcome` (every record in one `setMany`, nothing recorded when it throws; one `set` each without it) and `syncProgress`, all reading one classification of pending, parked or behind a parked event. `streamStateBacking(store, { prefix })` adapts a `ListenableKeyValueStore` to the replicator's stream state, so a device keeps replication state in the same backing.

`LocalTagStats` (what `SyncStatus.syncProgress` returns) gains `oldestPendingAt`: each tag's oldest pending `occurredAt` in epoch milliseconds, or `null` when none pends. Memory, SQLite and Postgres compute it; the conformance suite checks it on every store with `SyncStatus`.
