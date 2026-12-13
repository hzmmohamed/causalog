---
"causalog": minor
"@causalog/sync": minor
"@causalog/postgres": minor
"@causalog/sqlite": minor
"@causalog/kv": minor
---

A hub is configured in one place (SEC04): `Sync.hub({ admit, receive })` in `@causalog/sync/hub`, with `admit: Admission.make(registry, { relations, standing })` and `receive: (actor, selection) => …`, functions the application supplies until the policy derives them (A06, 0.4). The actor is the caller's `Actor`, as the authentication middleware (`syncAuthentication()`, I03) provides it; `Sync.hub<App>` types its `app`. `SyncGatekeeper`, `SyncCallerGate` and `gatekeeper` are gone: `canRead` is now `receive`, and `authorizeChain` is replaced by admission, which refuses a chain backlinking an event outside the actor's standing as of the device's last acknowledged position (quarantine replaces the refusal later). `SyncServer.layer(options)` builds the server alone; `SyncServerLive` admits by structure only, as before, and its methods take a `caller` instead of a gate.

The hub records, per device (`origin`), the last position it acknowledged and the device's registry fingerprint, in the `DeviceLedger` port (`causalog/internal`), which every store layer that provides `SyncInbox` now provides: a `<table>_devices` table on Postgres (layout 5) and SQLite (layout 7), its own keys on the key-value store, a map in memory. The hub's `SyncServer` now needs `DeviceLedger`.

**Migrating:**

```ts
// Before
EventSyncHandlers.pipe(
  Layer.provideMerge(SyncServer.gatekeeper<App>({ forCaller: (actor) => Effect.succeed({ authorizeChain, canRead }) })),
  Layer.provideMerge(SyncServerLive),
)

// After
Sync.hub<App>({
  admit: Admission.make(registry, { standing: (actor, asOf) => … }),
  receive: (actor, { via, nodes }) => …,           // what canRead answered
})
```
