---
"causalog": minor
"@causalog/sync": minor
"@causalog/sqlite": minor
"@causalog/kv": minor
"@causalog/api": minor
"@causalog/atom": minor
"@causalog/alchemy": minor
"@causalog/testing": minor
---

Constructors, layers and service keys follow one rule (X-3, ST-4, SQ-1).

- **Breaking:** a draft chain is made with `DraftEventChain.make(registry, options?)`; `DraftEventChain.create` is gone, with no alias. Replace each `DraftEventChain.create(` with `DraftEventChain.make(`.
- **Breaking (run-time identity):** every service key is `"causalog/<Name>"`. The core's `EventStore`, `EventStoreReader`, `EventStoreWriter`, `Sequenced`, `Prunable`, `AliasTable` and the sync ports (`SyncQueue`, `SyncInbox`, `SyncWatermark`, `SyncStatus`, `DeviceLedger`, `QuarantineStore`, `Hub`), sync's device and hub services and RPC middleware, `@causalog/kv`'s `StoreCallLabel`, `@causalog/api`'s Ai `Proposals` and `@causalog/alchemy`'s commit-token cell move from a bare name or `"@causalog/…"` to `"causalog/…"`. Code that uses the classes is unaffected; code that matched a key's text (a `Context.Service` declared by hand with the old key, a test reading `StoreRegistryMismatched.service`) changes with it. No key reaches the wire or stored data.
- `Sqlite.layerDurableObject(registry, options?)`: the SQLite store of a Cloudflare Durable Object, `Sqlite.layer` with `maxBoundParameters: 100` (its other options apply as they do to `Sqlite.layer`).
