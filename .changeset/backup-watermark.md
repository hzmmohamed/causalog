---
"causalog": minor
"@causalog/sync": minor
"@causalog/kv": minor
"@causalog/sqlite": minor
"@causalog/testing": minor
---

The backup-safe watermark (T51, `docs/architecture/operations.md` §1). A device deletes a synced event only once the hub has declared it below its backup-safe watermark, and after a restore of the hub (a new hub instance) offers again every synced event above the watermark it last recorded, so the restored hub loses nothing.

- **Sync protocol version 5** (`docs/spec/sync-protocol.md` §5.1): `Handshake` answers `backupSafe`, and `SubmitBatch` answers `hubInstance` and `backupSafe`. `hubInstance` is now the hub store's instance id unless the host provides `SyncHubInstance` (which a restore must then change). The window is `[4, 5]`: version 3 leaves it, with its recorded traffic.
- **Hub:** `Sync.hub` takes a required `backupSafe` option, `(head) => Effect<Position>`: `SyncServer.backupSafeBehind(window)` (the head minus a window of sequence numbers) or `SyncServer.backupSafeAtHead` (a hub never restored, as in tests; `SyncServerLive`'s). `SyncServer.layerTrusted({ backupSafe })` is `SyncServerLive` with its own watermark; `SyncServer.watermark()` reads the store's instance and watermark.
- **Device:** `handshake(request)` sends `Handshake` and records the watermark; `WorkerConfig.handshake` makes `SyncWorker` send it before its first cycle and after each outage; `drainPending` takes `handshake` too. `Hub.submit` returns `{ results, watermark? }` in place of the bare results.
- **Stores:** `Prunable.deleteEvents` refuses a synced event above the recorded watermark with the new reason `ABOVE_BACKUP_WATERMARK` on the device stores (memory, key-value, SQLite), which provide the new `SyncWatermark` port (`recordWatermark`, `watermark`). A synced event acknowledged with no hub token, or before any watermark was recorded, is kept. Key-value layout 5 (a `synced:` mark carries the hub sequence; `meta:backupWatermark`), SQLite layout 10 (`hub_seq` column; a `backup_watermark` meta row). Postgres records no watermark.
- **Testing:** the delete contract checks `ABOVE_BACKUP_WATERMARK` on stores that provide `SyncWatermark`.

**Migrating:** pass `backupSafe` to `Sync.hub` (for a Postgres hub, `SyncServer.backupSafeBehind(n)` with `n` covering the point-in-time-recovery window); devices send `handshake(handshakeRequest(registry, origin))` when they connect (or set `WorkerConfig.handshake`) to learn the watermark before deleting anything.
