# Error names (X-4)

**Status:** decided (DR-83, the owner's answer to #360 on #487, 2026-12-23). The reasoning, the census of every
tag and the options weighed are in [`../factory/batches/2026-12-23-api-decisions.md`](../factory/batches/2026-12-23-api-decisions.md)
§2; this page is the rule and the names that follow from it. G3 applies it in parts: #366 (G3a) the storage
failures and protocol 10; #494 (G3b) sync's errors; #495 (G3c) the core's names; #523 (G3f) the verdicts, the
testing names, JSON Logic and the projector; the later parts the other renames. Protocol 10's tags are fixed when the last part merges.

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

## Sync's errors (G3b, #494)

The sync package's tags, by the rule, on protocol 10's wire without another version (P-1). The core's tags they
reuse are named in G3c (`ContentAddressMismatched`, `CausalParentMissing`, below), where
`EventNotFoundInRemoteError` and `BacklinkTagMismatchError` merge into the core's tags (B-1).

| Was | Is | Retryable |
|---|---|---|
| `ChainValidationError` | `ChainRefused { chainId, eventId, reason }` (a check's refusal with no error of its own); `PayloadNotCanonical`, `ContentAddressMismatched` (the hub's own checks); `ChainMalformed { chainId, reason }`, `reason` one of `backlinkBeforeDefinition`, `dependencyCycle`, `duplicateId` | no |
| `PendingDependencyError` | `DependencyRefused { chainId, dependsOnChainId }`; `DependencyPending { chainId, dependsOnChainId, retryAfterMs? }` | no; yes |
| `AuthorizationError` | `Unauthenticated` (no caller under a judging hub); `DeprecatedEventSubmitted { chainId, eventId, tag }` | no |
| `SyncPersistenceError` | the store's own tag: `StorageUnreachable`, `StorageBusy` (retry) or `StorageRejected` (final, B-2), each with the hub's message and none of the store's; `BacklinkMissing`, `PayloadNotCanonical`, `ContentAddressMismatched`, `CausalParentMissing` (final); the device's "not sent" is `HubUnreachable` | as the tag says |
| `PathAgreementFailed` | `PathAgreementViolated { violations, chainId?, eventId? }`, now a schema class that travels | no |
| `BatchTooLargeError`, `ChainTooLargeError` | `BatchTooLarge { bytes, chains, budget, limit, count }`, `ChainTooLarge { chainId, bytes, maxBytes }` | yes; no |
| `ReplicationIntegrityError` | `ReplicatedEventRejected { streamKey, eventId, reason }`, `reason` the store's tag | no |
| the hub's "requires at least one filter" | `FetchFilterMissing` | no |

`isRetryable` reads the tag alone: `StorageUnreachable`, `StorageBusy`, `DependencyPending` and the device's
`HubUnreachable` are sent again, every other chain error is final. `replicateFromRemote` passes the hub's answer
on as it came (B-3): an event the hub does not hold is the hub's not-found tag, its storage failure keeps its tag,
and a hub out of reach is `HubUnreachable`; the replicator answers a fetch that drops as `ReplicationUnavailable
{ phase: "fetch" }`. AU-4: `Unauthenticated` and `AuthenticationUnavailable` are the root's alone (no longer in
the `Authentication` namespace), and `Authentication.Subject` is `Authentication.SignedIn`.

## The verdicts, the testing names, JSON Logic and the projector (G3f, #523)

None of these travels on protocol 10's wire, so the protocol keeps its version (P-1).

| Was | Is |
|---|---|
| `GateFailed`, `VerifyFailed`, `StoryFailed` | `DeployRefused { model, findings }`, `ModelUnverified { report }`, `StoryDeviated { story, step, reason, broken, played }` (`step` counts from 0; the message says "step 1" for the first) |
| the gate's findings `DomainLintFinding`, `RegistrySkew` | `DomainLintUnaccepted { finding }`, `DevicesStranded { fingerprint, tag, revision, reads }` |
| `UnpinnedFilter`, `DifferentialMismatch`, `StoreLawViolation`, `MergeContradiction`, `OrderDependence` | `FilterUnpinned`, `StoreDifferedFromMemory`, `StoreLawViolated`, `UnderMergeContradicted`, `FoldOrderDependent` |
| `JsonLogicError` | `JsonLogicOperatorUnsupported { operator }`, `JsonLogicRuleMalformed`, `JsonLogicFieldUndeclared { path }`, each a schema class with `message` and `rule`; their union is `JsonLogicFailure`, and an internal fault is a defect. `matches` is an Effect; `matchesUnsafe` throws, for a hot path |
| `ApplyFailed`, `StepFailed`, `DdlParseError`, `DeclarationDriftError`, `DeclarationError`, `EmitError`, `ProjectorLeaseLostError`, `ProjectorPoisonError` | `ProjectorHandlerThrew`, `ProjectorStepRolledBack`, `DdlUnparsable`, `DeclarationDrifted`, `DeclarationUnreadable`, `ProjectorRowRefused`, `ProjectorLeaseLost`, `ProjectorEventPoisoned` (F-1) |
| `LookupError`, `ReadFreshnessConfigError` | `LookupTableUndeclared`, `UnitNotInteractive`; `UnitIncomplete` keeps its name |
| the template's own `DeployRefused` | `DeployUnconfigured` (F-2): a missing setting or an unreadable manifest, so `DeployRefused` is the gate's alone |

## The core's names (G3c, #495)

The core's tags by the rule, each a `Schema.TaggedError`, so each can travel. Four of them are on protocol 10's
wire (`CausalParentMissing`, `BacklinkTagInvalid`, `ContentAddressMismatched`, `AuthorMismatched`) and change
its tags without another version (P-1), with the two merges of B-1.

| Was | Is |
|---|---|
| `EventStoreSchemaPendingError` | `StoreLayoutNotMigrated { table, expectedLayout }` (beside `StoreLayoutTooNew`) |
| `EventNotFoundError`, sync's `EventNotFoundInRemoteError { eventId }` | `EventNotFound { id }`: one tag, from a store's `getById` and a hub's `FetchEvent` alike; "not held" and "not readable" stay indistinguishable |
| `EventTagMismatchError` | `EventTagMismatched { id, expectedTag, actualTag }` |
| `PredicateEvaluationError` (a plain `Error`) | `PredicateThrew { predicate, cause }`, a defect: a read dies with it. The memory and key-value stores no longer answer it as `StorageRejected` |
| `BacklinkMigrationError` (one tag, told apart by `detail`, surfaced as a `StorageRejected`'s cause) | the read fails with the migration's own tag: `BacklinkMigrationThrew { eventId, tag, key, detail }` (its `migrate` failed), `BacklinkMigrationAnswerRejected { eventId, tag, key, reason, answer }` (`reason` one of `notAnId`, `outsideCausalPast`, `wrongTag`), `StoredPayloadUndecodable`, `StoredTagUndeclared { eventId, tag }`, `BacklinkMissing` (without `rev`), `CausalParentMissing` (an ancestor the store lacks), or the storage failure. Their union is `BacklinkMigrationFailure`; a read of decoded events fails with `ReadFailure = StorageFailure \| BacklinkMigrationFailure` |
| `ChainExecutionError { refName, message }` | `DraftPayloadInvalid { node, message }` (a payload its schema refuses), `PayloadNotCanonical` (no canonical form), `ChainRefUnresolved { ref, reason, node, backlink }` (`reason` one of `undefined`, `unsatisfiedSlot`, `nullBacklink`); their union is `ChainResolutionFailure` |
| `MissingCausalParent`, `InvalidBacklinkTag` (with sync's `BacklinkTagMismatchError`, which adds `chainId` and `eventId`), `UnknownOperation` | `CausalParentMissing`, `BacklinkTagInvalid` (`chainId?`, `eventId?` when a hub refuses a chain), `OperationUnknown` (rule 1) |
| `ContentAddressMismatch`, `StoreRegistryMismatch`, `ActorBacklinkMismatch`, `AuthorMismatch`, `RewriteEventMismatch` | `ContentAddressMismatched`, `StoreRegistryMismatched`, `ActorBacklinkMismatched`, `AuthorMismatched`, `RewriteEventsMismatched` (rule 2) |
| `RewriteQueryDiffers` | `RewriteAnswerChanged` |

The Api answers a read's migration failure, like a rejected statement, as a defect with no detail.

## The other names (the later parts of G3)

| Today | Becomes |
|---|---|
| `ConflictRetryExhausted` | `AppendConflicted { attempts }` |
| `RequirementFailed` | the refusal's own name (CM-1), or `CommandRefused` if a wrapper survives |
