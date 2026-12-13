# @causalog/sync

Sync for [causalog](../causalog#readme): devices push the events they wrote to a hub and pull the hub's
events back, over the sync protocol of `docs/spec/sync-protocol.md` (version 3) on Effect RPC.

```sh
npm install causalog @causalog/sync effect
```

Three entry points, each a set of namespaces:

| Entry | What it holds |
|---|---|
| `@causalog/sync` | The protocol: `SyncProtocol` (versions, request and response schemas, byte limits), `SyncRpc` (the RPC group `EventSyncRpcs`), `SyncRpcMiddleware` (the version and authentication middlewares, `SyncCaller`), `WireChain` (a chain on the wire), and `SyncHub`, the `Hub` client a device talks to its hub through |
| `@causalog/sync/hub` | The hub: `SyncServer` (admits pushed chains into the hub's store, answers fetches; `gatekeeper<Caller>` for the host's authorization) and `SyncRpcServer` (the RPC handlers, `EventSyncHandlers`) |
| `@causalog/sync/device` | The device: `SyncClient` (`pushOnce`, the `SyncWorker`), `PushScheduler`, `Replicator`, `ReplicationStream` and `StreamState` |

The ports a store implements for sync (`Hub`, `SyncQueue`, `SyncInbox`, `SyncStatus`) are the core's: every
store layer provides them, and this package uses them. The host provides the authentication middleware and its
caller type (`SyncCaller`); a `SubmitBatch` span carries its attributes under `causalog.sync` unless the host
provides another prefix (`SyncRpcServer.SyncSpanPrefix`).

The entries' API is in `api/causalog-sync.api.md`. Peers: `causalog` and `effect` at `^4.2.1`.

MIT — see [LICENSE](./LICENSE).
