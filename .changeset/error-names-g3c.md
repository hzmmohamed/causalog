---
"causalog": minor
"@causalog/postgres": minor
"@causalog/sqlite": minor
"@causalog/kv": minor
"@causalog/sync": minor
"@causalog/api": minor
"@causalog/alchemy": minor
"@causalog/testing": minor
"@causalog/projection": minor
"@causalog/projection-postgres": minor
---

The core's errors are named like events: the subject, then what happened (X-4). The tags that travel on the sync wire change inside protocol 10, which keeps its version.

- Renamed: `MissingCausalParent` → `CausalParentMissing`, `InvalidBacklinkTag` → `BacklinkTagInvalid`, `ContentAddressMismatch` → `ContentAddressMismatched`, `StoreRegistryMismatch` → `StoreRegistryMismatched`, `ActorBacklinkMismatch` → `ActorBacklinkMismatched`, `AuthorMismatch` → `AuthorMismatched`, `RewriteEventMismatch` → `RewriteEventsMismatched`, `RewriteQueryDiffers` → `RewriteAnswerChanged`, `EventStoreSchemaPendingError` → `StoreLayoutNotMigrated`, `EventNotFoundError` → `EventNotFound` (its field is `id`), `EventTagMismatchError` → `EventTagMismatched`, `PredicateEvaluationError` → `PredicateThrew`, and `@causalog/api`'s `UnknownOperation` → `OperationUnknown`.
- Sync's own `EventNotFoundInRemoteError` and `BacklinkTagMismatchError` are gone: the hub answers a missing event with the core's `EventNotFound { id }`, and a backlink of the wrong tag with `BacklinkTagInvalid`, which now also names the `chainId` and `eventId` when the hub refuses a pushed chain.
- `ChainExecutionError` is split into `DraftPayloadInvalid { node, message }` and `ChainRefUnresolved { ref, reason, node, backlink }`; a payload that is not canonical is refused with `PayloadNotCanonical`. `ChainResolutionFailure` is their union.
- `BacklinkMigrationError` is split into `BacklinkMigrationThrew`, `BacklinkMigrationAnswerRejected` (with `reason`: `notAnId`, `outsideCausalPast` or `wrongTag`) and `StoredTagUndeclared`. A read-time migration fails with these, with `StoredPayloadUndecodable`, `BacklinkMissing` or `CausalParentMissing`, not with `StorageRejected`: `BacklinkMigrationFailure` is their union, and a decoded read (`getById`, `query`, `subscribe`, `captureContext`, `readRange`, the queries) fails with `ReadFailure`, which is `StorageFailure | BacklinkMigrationFailure`.
- `BacklinkMissing`'s `rev` and `requiredFrom` are now optional (`number | undefined`), in the type and on the sync wire: a read-time migration raises it for an old event that lacks a required backlink, which has no revision to name. Code that reads `e.rev` or `e.requiredFrom` as a number no longer compiles; check for `undefined` first.
- The memory store no longer wraps a filter predicate that throws as `StorageRejected`: it is a defect (`PredicateThrew`).

**Migrating:** rename each tag where you catch it (`Effect.catchTag("MissingCausalParent", …)` becomes `Effect.catchTag("CausalParentMissing", …)`). Code that caught `ChainExecutionError` catches `DraftPayloadInvalid`, `ChainRefUnresolved` and `PayloadNotCanonical`; code that caught `BacklinkMigrationError` catches the three tags that replace it.
