---
"@causalog/kv": minor
"causalog": patch
---

New package `@causalog/kv` (T31, first half): the key-value store rebuilt on the 0.1 store contract. `Kv.layer(registry, { store, prefix?, onMetric?, localOnlyTags? })` provides `EventStore`, its reader and writer, `Sequenced`, `Prunable` and `SyncInbox` over a `ListenableKeyValueStore` (get, set, optional all-or-nothing `setMany`, delete, keys by prefix, a change listener); `ListenableKeyValueStore.memory()` is a memory backing. A chain is written with one `setMany`, so a failed write leaves nothing; a backing without it gets the events parents first, and a failure leaves a valid prefix. Deletions go descendants first. The layout version is kept in a meta key (`StoreLayoutTooNew` for a newer one). Store-call metrics (`KvStoreMetric`, `StoreCallLabel`, `withStoreCallLabel`). It passes `@causalog/testing`'s conformance suite; `SyncQueue` and `SyncStatus` follow in PR123. The core's internal entry exports `descendantsFirst`.
