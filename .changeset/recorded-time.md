---
"causalog": minor
"@causalog/sync": minor
"@causalog/postgres": minor
"@causalog/sqlite": minor
"@causalog/kv": minor
"@causalog/testing": minor
---

Recorded time at the hub (TM02, DR-23). A hub built with options (`Sync.hub`, `SyncServer.layer`, `layerTrusted`) quarantines an event whose claimed time is more than its `clockAhead` window (default 5 minutes; `false` for none) ahead of its `Clock`, with reason `ClockAhead` (`Admission.CLOCK_AHEAD`), never refusing it; an event backlinking one runs its own checks and is held with it if they admit it. `Quarantine.releaseDue()` accepts them, parents first, once the hub's clock passes their claimed time; the hub runs it before every `SubmitBatch`. `SyncServerLive` (no options) has no window.

Sync protocol version 8 (the window is now [7, 8]; version 6 is refused with `ProtocolTooOld`): an admitted event's verdict may carry `flag: "older than last sync"` (`SyncServer.OLDER_THAN_LAST_SYNC`) when its claimed time is older than the device's last acknowledged sync; version 7 devices get the verdicts without it. `SyncOutcome`'s `Synced` takes the `flag`, and every store's `syncProgress` counts it under `reasons` with the new outcome `Flagged` (a key-value `verdict:` mark beside the `synced:` one; SQLite's `sync_reason` on a synced row; Postgres keeps the sidecar row as verdict `Flagged`). The device ledger's `acknowledgedAt` is now the hub's `Clock`, not `Date.now()`.

`DomainLint.clockAuthority(registry, folds, { allow })` flags a `latest` or `first` over a tag of authoring class `"device"`: the claimed time decides it between devices. `@causalog/testing/sync` adds `SyncLaws.skewedClocks`, the skewed-clock law (a correct, a 10 minutes fast and a day slow device).
