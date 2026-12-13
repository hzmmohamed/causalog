---
"causalog": minor
"@causalog/testing": patch
---

One `Hub` port in place of `Sender`, `Transport`, `Fetcher` and `RemoteSource` (T12, PR128). The store kit (`causalog/internal`) exports the types `Hub` and `HubService` instead of `Fetcher` and `RemoteEventFetcher`: a store's `SyncInbox.replicateFromRemote` now needs `Hub` in context and fetches through `hub.fetchEvent`. `Hub` has `handshake`, `submit(chains)` (batch only: the single-chain `submit` and `SubmitChainRequest` are gone), `fetchEvent` and `fetchByFilter`. `@causalog/testing`'s replication contracts provide a `Hub` that only fetches.
