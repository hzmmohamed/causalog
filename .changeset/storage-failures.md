---
"causalog": minor
"@causalog/postgres": minor
"@causalog/sqlite": minor
"@causalog/kv": minor
"@causalog/sync": minor
"@causalog/api": minor
"@causalog/alchemy": minor
"@causalog/atom": minor
"@causalog/testing": minor
---

Storage failures are named by what the caller can do (X-4, DR-83). `PersistedStorageError` is replaced by `StorageUnreachable` (the storage could not be reached: retry later), `StorageBusy` (a deadlock, a serialization race, a lock timeout, `SQLITE_BUSY`: retry) and `StorageRejected` (any other statement the store refused: a bug or a layout problem), with `StorageFailure` the union of the three; a stored row that does not decode is `StoredRowUndecodable`. Each store classifies the driver's error by its cause, in one place (`storageFailureOf` in `causalog/store/authoring`), and keeps the driver's error as the cause (SQLite too). The store layers classify their own `SqlError`, so a layer that cannot connect fails with `StorageUnreachable`, not a raw `SqlError`. A key-value backing throws `StorageUnreachable` or `StorageBusy` to say so; anything else it throws is `StorageRejected`, with the thrown value as its cause. A store author classifies with `storageFailureOf(cause, message?)`, and a key-value backing's throws with `backingFailureOf(thrown, message?)`, both in `causalog/store/authoring`.

Over the wire, `StorageUnreachable` and `StorageBusy` answer 503 and are retryable (`@causalog/api`'s RPC, HTTP and MCP surfaces, the sync RPCs, the Worker and AWS store layers when their client cannot connect); a `StorageRejected` is logged on the server and sent as a defect with no detail, so no statement's text leaves it. An Alchemy host whose store cannot be built answers by the cause: 503 with `StorageUnreachable` or `StorageBusy`, 500 with no body otherwise.

Breaking: sync protocol 10, and its window is 10 alone (DR-21's one exception before the first release): a hub refuses versions 8 and 9 with `ProtocolTooOld { minimum: 10 }`. `FetchByFilter` answers a foreign cursor with `PositionFromAnotherInstance`. `MissingParentError` (`causalog/sync-ports`) and `ReplicationStorageError` (`@causalog/sync`) are gone: a replication's storage failure passes through as its own tag. `@causalog/postgres` no longer exports `describeSqlError` or `liveNodesCreatedTotal`. `Postgres.LayerError`, `Sqlite.LayerError` and `Kv.LayerError` name `StorageFailure` in place of `SqlError` or `PersistedStorageError`.
