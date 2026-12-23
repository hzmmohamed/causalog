# Error names (X-4)

**Status:** decided (DR-83, the owner's answer to #360 on #487, 2026-12-23). The reasoning, the census of every
tag and the options weighed are in [`../factory/batches/2026-12-23-api-decisions.md`](../factory/batches/2026-12-23-api-decisions.md)
§2; this page is the rule and the names that follow from it. G3 applies it in parts: #366 (G3a) the storage
failures and protocol 10; the later parts the other renames. Protocol 10's tags are fixed when the last part merges.

## The rule

An error is named like an event: **the subject, then what happened to it**, and the name ends in the predicate.

1. The subject is a noun of the vocabulary (`Event`, `Backlink`, `Chain`, `Batch`, `Storage`, `StoreLayout`,
   `Input`, `Position`, `Hub`, `Model`); the predicate a past participle (`Rejected`, `Refused`, `Threw`,
   `Mismatched`, `Exceeded`) or a state (`NotFound`, `TooLarge`, `Unreachable`, `Busy`, `Undecodable`, `Missing`).
2. No suffix and no noun of outcome: never `…Error`, `…Exception`, `…Failure`, `…Failed`, `…Mismatch`,
   `…Violation`. A test over `api/errors.md` refuses them once every part has merged.
3. One tag per condition the caller would act on differently (retry or not, whose bug); one tag with a field when
   the conditions differ only in a quantity (`BatchTooLarge { budget }`). Reuse a specific tag before adding one.
4. A union of errors is not an error: it is named for what it groups (`StorageFailure`, `CommandFailure`).
5. An author's refusals follow the same rule (`BookAlreadyLoaned`); the guide and the template show it.

## The storage failures (G3a, #366)

`PersistedStorageError` is gone. A store classifies the driver's error in one place,
`storageFailureOf(cause, message?)` (`causalog/store/authoring`), by walking `cause` and `errors`: a connection
condition anywhere on the chain wins, then a busy one, else the statement was rejected. The first `code` on the
chain is kept. A key-value backing throws `StorageUnreachable` or `StorageBusy` to say so; anything else it throws
is `StorageRejected`, with the thrown value as the cause (`backingFailureOf`).

| Tag | Kind | Retryable | HTTP | Raised when |
|---|---|---|---|---|
| `StorageUnreachable` | expected | yes | 503 | the connection was refused, lost or never made; the server is shutting down or out of connections (SQLSTATE class 08, 57P01–03, 53300; `ECONNREFUSED`, `ECONNRESET`…; `SqlError` reason `ConnectionError`) |
| `StorageBusy` | expected | yes | 503 | a deadlock, a serialization race, a lock timeout (40P01, 40001, 55P03), or `SQLITE_BUSY` |
| `StorageRejected` | defect | no | 500 | any other statement the store refused: a constraint, a missing table, a syntax error, a permission, `SQLITE_LOCKED` |
| `StoredRowUndecodable` | defect | no | 500 | a stored row (`row`: its key or id) does not decode, beside `StoredPayloadUndecodable` |

`StorageFailure = StorageUnreachable | StorageBusy | StorageRejected` is the type. On the wire (`@causalog/api`,
the sync RPCs, an Alchemy host) `StorageUnreachable` and `StorageBusy` travel with a generic message and none of
the store's detail; a `StorageRejected` is logged where it happened and sent as a defect with no detail, so no
statement's text leaves the server. `MissingParentError` (unreachable since protocol 8) and
`ReplicationStorageError` are deleted; the storage tags pass through replication as they are.

## The other names (the later parts of G3)

| Today | Becomes |
|---|---|
| `EventStoreSchemaPendingError` | `StoreLayoutNotMigrated` |
| `EventNotFoundError`, `EventNotFoundInRemoteError` | `EventNotFound` (one tag; "not held" and "not readable" stay indistinguishable) |
| `EventTagMismatchError` | `EventTagMismatched` |
| `PredicateEvaluationError` | `PredicateThrew` (a defect) |
| `BacklinkMigrationError` | `BacklinkMigrationThrew`, `BacklinkMigrationAnswerRejected { reason }`, `StoredPayloadUndecodable`, `BacklinkMissing`, `StoredTagUndeclared`, or a storage failure |
| `ChainExecutionError` | `DraftPayloadInvalid`, `PayloadNotCanonical`, `ChainRefUnresolved { ref, reason }` |
| `JsonLogicError` | `JsonLogicOperatorUnsupported`, `JsonLogicRuleMalformed`, `JsonLogicFieldUndeclared` (internal ones a defect) |
| `AuthorizationError` | `Unauthenticated`, `DeprecatedEventSubmitted` |
| `BacklinkTagMismatchError` | `BacklinkTagInvalid` |
| `BatchTooLargeError`, `ChainTooLargeError` | `BatchTooLarge { budget }`, `ChainTooLarge` |
| `ChainValidationError` | `ChainRefused`, `PayloadNotCanonical`, `ContentAddressMismatched`, `ChainMalformed { reason }` |
| `PendingDependencyError` | `DependencyRefused` (final), `DependencyPending` (retry) |
| `SyncPersistenceError` | dissolved into what it wraps: the storage failures, `CausalParentMissing`, `BacklinkMissing`, `PayloadNotCanonical`, `ContentAddressMismatched`, `HubUnreachable` |
| `ReplicationIntegrityError` | `ReplicatedEventRejected { streamKey, eventId, reason }` |
| `InvalidInput`, `MissingCausalParent`, `InvalidBacklinkTag`, `UnknownOperation`, `UnpinnedFilter` | `InputInvalid`, `CausalParentMissing`, `BacklinkTagInvalid`, `OperationUnknown`, `FilterUnpinned` (rule 1) |
| `ContentAddressMismatch`, `StoreRegistryMismatch`, `ActorBacklinkMismatch`, `AuthorMismatch`, `RewriteEventMismatch` | `ContentAddressMismatched`, `StoreRegistryMismatched`, `ActorBacklinkMismatched`, `AuthorMismatched`, `RewriteEventsMismatched` (rule 2) |
| `DifferentialMismatch`, `StoreLawViolation`, `MergeContradiction`, `OrderDependence`, `RewriteQueryDiffers` | `StoreDifferedFromMemory`, `StoreLawViolated`, `UnderMergeContradicted`, `FoldOrderDependent`, `RewriteAnswerChanged` |
| `ConflictRetryExhausted` | `AppendConflicted { attempts }` |
| `GateFailed`, `VerifyFailed`, `StoryFailed` | `DeployRefused { findings }`, `ModelUnverified { report }`, `StoryDeviated` |
| `RequirementFailed` | the refusal's own name (CM-1), or `CommandRefused` if a wrapper survives |
| `PathAgreementFailed` | merged into `PathAgreementViolated` |
| the hub's "no filter" and "no event" reads | `FetchFilterMissing`, `EventNotFound` (G3a answers them as `StorageRejected` until then) |
