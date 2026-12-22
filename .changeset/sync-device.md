---
"@causalog/sync": minor
---

`Sync.device` on `@causalog/sync/device` assembles a device in one call (SY-4), with its origin and registry given once:

```ts
const device = Sync.device(registry, {
  origin: "courier-phone-17",
  hub: Sync.http("https://events.example.com/rpc", { bearer: token }), // or Sync.rpc(makeClient, { bearer })
  push: { selectors: [], holdBack: "2 hours" },
  pull: [scansAt({ hub: "cairo" })],
  state: Sync.stateInBacking(streamStateBacking(backing)), // or Sync.stateInMemory
}) // Layer<Sync.Device, never, Store.Device>; Sync.http adds the HttpClient it takes from context

const report = yield* Sync.drain({ within: "25 seconds" }) // pushes, then pulls each selection
const health = yield* Sync.health
```

- `Sync.rpc(makeClient, { bearer })` takes the Effect that makes the RPC client (`RpcTest.makeClient(SyncRpc.EventSyncRpcs)` in a test) and makes it with the device's bearer and protocol middlewares, so a hub's layer no longer carries them.
- `push.holdBack` is `PushSchedulerConfig.deadline`, renamed: events younger than it leave only through a selector.
- `Sync.drain({ within })` replaces `drainPending({ deadline })` for a device: it opens a session, pushes, then pulls, and stops at its window (the push after at most one cycle, a selection interrupted where the window closes, mid-call or mid-page, and resumed by the next drain from its last stored page, with nothing lost or duplicated). Its report says why each half stopped (`pushed.stoppedBy`, `pulled.stoppedBy`). It fails with `SyncAuthDenied`, `ProtocolTooOld`, `ProtocolTooNew`, `ReplicationIntegrityError` or `ReplicationUnsupported`; an unreachable hub or a failing store ends it early and shows in `Sync.health`.
- **Breaking:** `SyncClient.SyncHealth`, which the worker's `health` ref and `Sync.health` share, gives `lastContactAt` and `failingSince` as `Option<DateTime.Utc>` (was epoch ms or `null`), `lastFailure` as `Option<string>`, and `failureKind` as `"Unreachable" | "Storage" | undefined` (was `null` while healthy).

The parts (`SyncClient`, `PushScheduler`, `Replicator`, `StreamState`, `SyncHub`) keep their names.
