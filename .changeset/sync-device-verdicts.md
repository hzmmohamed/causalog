---
"causalog": minor
"@causalog/sync": minor
"@causalog/sqlite": minor
"@causalog/postgres": minor
"@causalog/kv": minor
"@causalog/testing": minor
---

The device's sync worker tells the truth and never spins (T13, PR133).

- `SyncOutcome` is `Synced { token? } | Refused { reason } | Quarantined { reason }` on every store, recorded atomically per call. Refused and quarantined events leave the pending set for good (they stay stored, marked) and `syncProgress` counts them per tag (`refused`, `quarantined`, `reasons`). `SyncStatus.hubToken()` is the last hub commit token recorded, for a read `{ after: token }` against the hub.
- `getPendingChains` takes an optional `filter`, evaluated as the store's reads evaluate it and closed over pending ancestors.
- Stored layouts: SQLite 6, Postgres 4, key-value 3 (migrated in place when the store opens).
- `pushOnce` records the hub's verdicts; a cycle the hub defers entirely is `Retry` (with the hub's `retryAfterMs`), a storage failure is `StorageFailed`, never `Idle`. The worker backs off on both, reports `failureKind` in `SyncHealth` and uses the Effect clock. `drainPending` stops with `DONE`, `UNREACHABLE`, `STORAGE_FAILED`, `RETRY_LATER` or `DEADLINE`. `WorkerConfig.concurrency` is gone.
- Push selectors are data (DR-25): `PushScheduler.make(origin, { selectors: [{ name, filter, priority, window? }], deadline? })` replaces `PushSettings` and `StandingScope`.

**Migrating:**

```ts
// Before
const scheduler = yield* PushScheduler.make(origin, { deadline: Duration.hours(4) })
yield* scheduler.setStanding([{ descriptor: surveyScope({ survey }), kind: "activeSurvey" }])
yield* scheduler.updateSettings({ backlogInBackground: false })

// After
const scheduler = yield* PushScheduler.make(origin, {
  selectors: [{ name: "active survey", filter: surveyFilter(survey), priority: 10 }],
  deadline: Duration.hours(4), // omit to drain the backlog whenever connected
})
```
