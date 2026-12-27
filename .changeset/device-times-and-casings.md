---
"@causalog/sync": minor
"@causalog/testing": patch
---

The device's times are `DateTime` and `Duration` instead of epoch numbers, and its string enums have one casing (SY-9). Breaking for `@causalog/sync/device`; no wire field, RPC, header name or stored key changes, and a stream-state record a device stored before still reads.

Migration:

- `PushWorker.drainPending`'s `deadline` is an optional `DateTime.Utc` on the Effect clock, no longer required epoch milliseconds. Drop `deadline: Number.POSITIVE_INFINITY` (no deadline is now the default), and write `deadline: DateTime.add(yield* DateTime.now, { seconds: 25 })` for a window.
- `StreamState.isFresh(state, now, ttl)` takes a `Duration.Input` (`"5 minutes"`, `Duration.seconds(20)`); a number is still milliseconds, so a call that passes one keeps working.
- `Replicator.RunStats.durationMs: number` is `duration: Duration.Duration`, and so is `StreamState.RunRecord`'s. The stream-state record keeps the stored key `durationMs`, in milliseconds (`RunRecordSchema` maps the field), so stored records do not change. Code that serialises a `RunStats` or `RunRecord` itself, without the schema (for example with `JSON.stringify`), now writes a `duration` object instead of `durationMs: number`: encode it with `RunRecordSchema`, or write `Duration.toMillis(stats.duration)`.
- `PushWorker.SyncFailureKind` (`SyncHealth.failureKind`, `Sync.health`'s) is `"UNREACHABLE" | "STORAGE_FAILED"`, the drain's stop reasons for the same two conditions, instead of `"Unreachable" | "Storage"`.
- `PushScheduler.PushTier` (`PushBatch.tier`) is `"REQUESTED" | "SELECTOR" | "RESIDUAL"` instead of `"requested" | "selector" | "residual"`. A residual batch's `source` stays `"residual"`.
- `PushScheduler.PushWindow`'s `_tag` is Pascal: `"All"`, `"Since"`, `"OlderThan"` and `"Between"` instead of `"all"`, `"since"`, `"olderThan"` and `"between"`. `allWindow`, `since`, `olderThan` and `between` build them as before.

The device modules' headers open with what each module is for and an example that type-checks as an application's module (a sync test compiles each). The design notes they held (the residual, preemption, the derived key, what converged guarantees, the watermark per seed, the namespacing rule) are in `docs/architecture/sync-device.md`.

`@causalog/testing`: the sync laws and replicas drain with no deadline instead of `Number.POSITIVE_INFINITY`.
