---
"@causalog/sync": minor
"causalog": minor
"@causalog/kv": patch
"@causalog/postgres": patch
"@causalog/sqlite": patch
---

New package `@causalog/sync` (T44b): the sync code leaves the core. Its root entry holds the protocol and the `Hub` client (`SyncProtocol`, `SyncRpc`, `SyncRpcMiddleware`, `WireChain`, `SyncHub`), `./hub` the hub (`SyncServer`, `SyncRpcServer`) and `./device` the device side (`SyncClient`, `PushScheduler`, `Replicator`, `ReplicationStream`, `StreamState`), all as namespaces. The core keeps the ports the stores implement (`SyncPorts.ts`), now exported as values from `causalog/internal`, with `checkCanonical`, `toWireBacklinks` and `toWireEventIds`; its `EventChain` and `PersistedEvent` are types only, and `StreamStateKV` moves into the ports.

DR-25's renames: `deviceId` is `origin` on the wire and in the API (`SyncQueue.getPendingChains(origin, …)`, `buildPendingChains`'s `origin`, `PushScheduler.make(origin, …)`, `SyncHub.rpc(client, { origin })`); the RPC marker header's default is `x-causalog-rpc`; the hub's span attributes are `causalog.sync.*` by default (`SyncSpanPrefix`); the middleware's caller is `SyncCaller`, of the host's own type (`gatekeeper<Caller>` builds the `SyncGatekeeper`), in place of `CurrentUser { sub, email }`. The sync protocol is version 3: a hub answers versions 2 (through an adapter that reads `deviceId` as `origin`) and 3; version 1 leaves the window, with `DuplicateChainError` and version 1's `SubmitBatch` answer.
