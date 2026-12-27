---
"@causalog/sync": minor
"causalog": patch
"@causalog/testing": patch
---

Sync's names say what each part holds (SY-5, SY-6, X-3). The device's push worker is `PushWorker` and the root's client of the hub is `HubClient`. A trusted hub is built one way: `Sync.layerHubTrusted({ backupSafe, clockAhead? })` of `@causalog/sync/hub`, which needs its `backupSafe`. Every Layer is named `layer…`. No name ends in `Live`, and no two names differ only by case. A selection is made with `ReplicationStream.make`. The wire and the stored keys stay as they were: no RPC tag, header, middleware, stream key or key-value prefix changes, and the protocol version stays 10. Service keys don't change either: `PushWorker` keeps `"causalog/SyncWorker"`.

Breaking. Migration, old name → new name (no alias is left):

- `@causalog/sync/device`: `SyncClient` → `PushWorker`; `SyncClient.SyncWorker` → `PushWorker.PushWorker`; `SyncWorkerService` → `PushWorkerService`; `SyncClient.SyncWorkerLive(config?)` → `PushWorker.layer(config?)`; `SyncClient.defaultWorkerConfig` → `PushWorker.defaultConfig`; `SyncClient.pushOnce`, `.drainPending`, `.handshake` and the rest → the same names in `PushWorker`.
- `PushScheduler.PushSchedulerLive(origin, config?)` → `PushScheduler.layer(origin, config?)`; `PushScheduler.defaultPushSchedulerConfig` → `PushScheduler.defaultConfig`.
- `Replicator.ReplicatorLive` → `Replicator.layer`; `Replicator.makeReplicator` → `Replicator.make`.
- `StreamState.makeMemoryStreamStateStore` and `StreamState.makeKVStreamStateStore` are no longer exported. Use `StreamState.layerMemory` and `StreamState.layerKv(kv)`; to get the store itself, `Effect.provide(StreamStateStore, StreamState.layerKv(kv))`.
- `ReplicationStream.define(name, build)` → `ReplicationStream.make(name, build)`.
- The device's `Sync.device(registry, options)` → `Sync.layerDevice(registry, options)`; `Sync.stateInMemory` → `Sync.layerStateInMemory`; `Sync.stateInBacking(backing)` → `Sync.layerStateInBacking(backing)`. These keep their names: `Sync.Device`, `Sync.drain`, `Sync.health`, `Sync.http` and `Sync.rpc`.
- `@causalog/sync`: `SyncHub` → `HubClient` (`rpc`, `layerRpc`, `submitWithinBytes`).
- `SyncRpcMiddleware.syncAuthentication(options?)` → `layerAuthentication(options?)`; `syncCredentialsClient(headers)` → `layerCredentialsClient(headers)`; `syncBearerClient(token)` → `layerBearerClient(token)`; `syncProtocolClient(version?)` and the constant `SyncProtocolClient` → `layerProtocolClient(version?)` (write `layerProtocolClient()` for this code's version); `SyncProtocolCheck` → `layerProtocol`.
- `@causalog/sync/hub`: `Sync.hub(options)` → `Sync.layerHub(options)`. `SyncServer.layerTrusted(options)` → `Sync.layerHubTrusted(options)`, with the same options (`backupSafe` required, `clockAhead` kept as you passed it), and `SyncServer.SyncServerLive` → `Sync.layerHubTrusted`; it gives the RPC handlers and the `SyncServer` behind them. `SyncServerLive` declared the head and checked no clock, so its equivalent is `Sync.layerHubTrusted({ backupSafe: BackupSafe.atHead, clockAhead: false })`. `SyncServer.make` now needs its options (`HubOptions` or `TrustedHubOptions`). The hub's `Sync` also exports the type `TrustedHubOptions`.
- `SyncRpcServer.EventSyncHandlers` → `SyncRpcServer.layer`.

`causalog`: `SelectionNotCarried`'s description names `ReplicationStream.make`. `@causalog/testing`: its sync laws and `SyncReplicas` use the new names, and they behave as before.
