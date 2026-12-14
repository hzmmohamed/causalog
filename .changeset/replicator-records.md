---
"@causalog/sync": minor
---

The replicator records what it did (T14). With a `StreamStateStore` in context, `Replicator.run` records each completed run (`recordRun`: every seed's watermark, and a run record when it moved something), and `probe` records itself: unchanged confirms the seeds' watermarks (`recordConfirmed`), changed records that it looked (`recordProbe`). `probe`'s answer is "changed" (a count that differs in either direction), and its doc says so. New: `ReplicatorLive`, the `Replicator` layer. Removed (DR-15): `Replicator.resolve` and `ReplicationPlan`, and the key-value stream-state store's one-time migration of scope-keyed watermarks.

The hub: `fetchByFilter` lists only the ancestors the caller may receive (the `receive` gate is asked about each), and clamps `limit` itself to an integer in 1..100 (`clampFetchLimit`, `FETCH_BY_FILTER_MAX_LIMIT` in `SyncProtocol`; `NaN` is 100), as the RPC decoder does.

**Migrating:** drop the application's own `recordRun`/`recordConfirmed`/`recordProbe` calls around `run` and `probe` when the state store is in the replicator's context; replace `resolve(d)` with `run(d)`.
