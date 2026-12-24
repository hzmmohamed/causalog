---
"causalog": minor
"@causalog/sync": minor
"@causalog/testing": minor
"@causalog/postgres": minor
"@causalog/sqlite": minor
"@causalog/kv": minor
"@causalog/auth-oidc": minor
---

Sync's errors are named by the rule (SY-2), on protocol 10's wire without another version. A chain result and a call fail with these tags; the old ones are gone:

| Was | Is |
|---|---|
| `ChainValidationError` | `ChainRefused { chainId, eventId, reason }` (a check refused an event), `PayloadNotCanonical`, `ContentAddressMismatch`, or `ChainMalformed { chainId, reason }` with `reason` one of `backlinkBeforeDefinition`, `dependencyCycle`, `duplicateId` |
| `PendingDependencyError` | `DependencyRefused { chainId, dependsOnChainId }` (final) or `DependencyPending { chainId, dependsOnChainId, retryAfterMs? }` (retry) |
| `AuthorizationError` | `Unauthenticated` (no caller under a judging hub) or `DeprecatedEventSubmitted { chainId, eventId, tag }` |
| `SyncPersistenceError` | the store's own tag: `StorageUnreachable` or `StorageBusy` (retry), `StorageRejected` (final, with none of the store's text), `BacklinkMissing`, `MissingCausalParent`; a reply never sent is `HubUnreachable` |
| `PathAgreementFailed` | `PathAgreementViolated { violations, chainId?, eventId? }`, now a schema class that travels |
| `BatchTooLargeError` | `BatchTooLarge { bytes, chains, budget, limit, count }` |
| `ChainTooLargeError` | `ChainTooLarge { chainId, bytes, maxBytes }` |
| `ReplicationIntegrityError` | `ReplicatedEventRejected { streamKey, eventId, reason }`, `reason` the store's tag |
| a `FetchByFilter` with no filter (a `StorageRejected`) | `FetchFilterMissing` |

`isRetryable` reads the tag alone: `StorageUnreachable`, `StorageBusy`, `DependencyPending` and `HubUnreachable` are retried. `SyncInbox.replicateFromRemote` passes the hub's answer on as it came: an event the hub does not hold stays `EventNotFoundInRemoteError` (no longer a `StorageRejected` with it as cause), and a hub out of reach stays `HubUnreachable` (no longer a `StorageUnreachable`).

`Unauthenticated` and `AuthenticationUnavailable` are the root's (`import { Unauthenticated } from "causalog"`), no longer members of the `Authentication` namespace, and `Authentication.Subject` is `Authentication.SignedIn` (AU-4). The hub's handshake no longer compares the device's version against the version each feature arrived in: every version the window admits gets the alias table and the budgets.

**Migrating:** match the new tags where code matched the old ones:

```ts
// before: if (failure._tag === "PendingDependencyError") retry()
// after:
if (failure._tag === "DependencyPending") retry()
```
