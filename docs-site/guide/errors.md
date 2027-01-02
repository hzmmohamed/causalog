---
title: "Refusals and errors"
---

# Refusals and errors

Every error the library returns is a tagged value in the effect's error channel, so a caller recovers one by its
tag, `Effect.catchTag("StorageBusy", …)`, and the compiler checks that the effect can fail with it. The same tag
travels over every surface: an `Api` client fails with it, HTTP answers with its status and its tagged JSON, and an
MCP tool result carries it with `isError: true`.

An error is one of two kinds:

- **expected**: part of the API, typed and documented. This page lists each one under what the caller does about
  it: retry, tell the user, fix the call, and so on.
- **defect**: a bug, in the library or in the application's model (`ModelInvalid`, `ApiInvalid`, a law that fails
  in a test). A server sends it as HTTP 500, and as an MCP internal error, with no detail. Fix the code; do not
  catch it.

A requirement names its refusal with `refuse("BookAlreadyLoaned")`, and the command fails with that tag
([Commands](./commands#a-requirement)). The tag a requirement names is not in the catalogue, which lists all of
them as `CommandRefused`.

The [error catalogue](/reference/errors) is the full list, generated
from the source: each tag's kind, whether it is retryable, its HTTP status, its MCP mapping, the sync verdict it
gives, and its entry point. The tables below give the HTTP status; the catalogue's meaning column says more.

## Retry: the storage, a remote or a provider was busy or away

Nothing was decided. Repeating the same call can succeed, after a backoff (`Effect.retry` with a `Schedule`).

| Error | HTTP | When | What to do |
|---|---|---|---|
| `StorageBusy` | 503 | The storage could not do the work now: a lost deadlock or serialization race, a lock that gave up waiting, `SQLITE_BUSY` | Retry |
| `StorageUnreachable` | 503 | The store could not reach its storage: a connection refused or lost, a server shutting down or starting | Retry later |
| `StoreLayoutNotMigrated` | 503 | A store that does not migrate found its layout missing or older than its code's | Retry once the deploy step has migrated it |
| `ContextChanged` | 409 | An append given `validatedAgainst` found a new event that its context's pinned reads match | Read again, decide again, append again |
| `AppendConflicted` | 409 | A command's reads changed on every attempt its retries allowed; nothing was appended | Run the command again, or raise `retryOnConflict` |
| `AuthenticationUnavailable` | 503 | The identity provider could not be reached, so the credential was not judged | Retry later; this is not a failed sign-in |
| `HubUnreachable` | 503 | A call to the hub did not reach it, or its answer was lost: no verdict | The device queue sends it again |
| `ReplicationUnavailable` | 503 | The remote could not be reached ("offline") | Replication resumes when it is back |
| `SocketClosed` | 503 | A unit's socket (`Subscriptions.connect`) closed: the connection dropped or the object closed it | Connect again with `from` the last position delivered |
| `DependencyPending` | 409 | A submitted chain depends on another of the batch the hub has not processed yet | Send it again |
| `BatchTooLarge` | 413 | A submitted batch is over one of admission's budgets; nothing was persisted | Split the batch and resend |
| `ProjectorHandlerThrew` | 500 | A projector's handlers failed on a run of events | The projector retries the step |
| `ProjectorStepRolledBack` | 500 | A projector step failed and rolled back | The projector retries the step |
| `ProjectorLeaseLost` | 503 | Another instance claimed the projector's lease | Go back to standby |
| `UnitIncomplete` | 503 | A drain's run ended before a projection unit reached the store's head | Run the drain again |

## Tell the user: the command or its plan was refused

The call was well formed and the answer is no. Show the message; the error's fields say why.

| Error | HTTP | When | What to do |
|---|---|---|---|
| `CommandRefused` | 409 | A requirement of the command refused it. The error's tag is the name the requirement gave `refuse` (`BookAlreadyLoaned`), and `message` says why | Catch it by that name and show the message |
| `InputInvalid` | 400 | A command's input or a query's parameters did not decode with their schema | Show `path` (the field) and the message beside the field |
| `PlanChanged` | 409 | `Api.confirm` refused a plan: run now, the command drafts other events than the plan approved, or what the plan read changed | Show the new plan and ask again |
| `ProposalNotFound` | 404 | `Api.confirm` found no proposal of that id: expired, used up, or never made | Propose again |
| `EventNotFound` | 404 | No event with the requested id, or none the caller may read (answered alike) | Say it was not found; do not tell the two apart |

## Ask the caller to sign in again, or to stop

The caller's identity was missing or does not let them do this. Answered without detail on purpose.

| Error | HTTP | When | What to do |
|---|---|---|---|
| `Unauthenticated` | 401 | The request's credential is missing, malformed, expired or unknown | Sign in again |
| `SyncAuthDenied` | 401 | The sync caller presented no valid token | Refresh the device's token |
| `AuthorMismatched` | 403 | A submitted event's actor backlink is not the authenticated caller | Record events as the signed-in actor |
| `AuthoringClassRefused` | 403 | A submitted event's tag has authoring class `"hub"`: only the hub writes it | Run that command on the hub, online |
| `SocketRefused` | 403 | A unit refused a socket's upgrade: the application's filter refused the caller (401, 403), or the filter is too large to keep with a socket (413) | Sign in, or narrow the filter |
| `ReplicationDenied` | 403 | The remote refused replication of a stream | Act on the session: sign in, or drop the stream |

## Fix the call: the program asked for something it cannot have

A retry gives the same answer. The error names what to change in the calling code.

| Error | HTTP | When | What to do |
|---|---|---|---|
| `JsonLogicFieldUndeclared` | 400 | A payload predicate's `var` names a field its payload schema does not declare | Name a declared field |
| `JsonLogicOperatorUnsupported` | 400 | A payload predicate uses an operator outside the SQL compilers' set | Use an operator the compilers take |
| `JsonLogicRuleMalformed` | 400 | A payload predicate has a shape the SQL compilers do not take | Rewrite the predicate |
| `ChainRefUnresolved` | 400 | A chain's backlink names a node the chain does not define earlier, an input slot nothing satisfied, or null | Define the node first, or fill the slot |
| `DraftPayloadInvalid` | 400 | A chain node's payload failed to decode or encode with its event's schema | Give the node a payload of its schema |
| `EventTagMismatched` | 404 | The event with the requested id has a different tag than the caller expected | Ask for the id with its own tag |
| `PositionAhead` | 409 | A read-your-writes token names a position past the store's head, which this store never issued; or, for a declared projector's query (`Projector.query`), past the projector's checkpoint, still behind the head | Past the head: pass a token this store issued. Past a checkpoint: the one case a retry resolves, once the projector catches up ([Queries](./queries#a-declared-projector-s-tables-as-a-query)) |
| `PositionFromAnotherInstance` | 409 | A read or an append named a position another store instance issued; a restore is another instance | Read again from this instance |
| `QueryBoundExceeded` | 422 | A query with a `bound` and no materialisation policy selects more events than the bound | Narrow the query, or give it a policy ([Queries](./queries#bounds-and-materialisation-policies)) |
| `QueryUnserved` | 503 | A query read from a declared projector's tables (`Projector.query`) was run with no `Warm.layer` in context that keeps it | Provide `Warm.layer` with the model the query is in ([Queries](./queries#a-declared-projector-s-tables-as-a-query)) |
| `OperationUnknown` | 404 | `run_operation` was given a name the `Api` does not expose | Pick a name `find_operations` lists |
| `FetchFilterMissing` | 400 | A `FetchByFilter` named no filter | Name a filter; the hub serves no page of everything |
| `EventDeletionRefused` | 409 | `deleteEvents` refused the call and deleted nothing | Read the reason each refused id gives |
| `DestinationNotEmpty` | 409 | `Export.toDirectory` was given a directory that holds files | Export into an empty or absent directory |
| `UnknownTagsHeld` | 409 | `Export.run`: the store holds events of tags its registry does not declare | Export with a registry that declares them |
| `RewriteTargetNotEmpty` | 409 | `Rewrite.apply` was given a store that already holds events | Apply the rewrite to an empty copy |
| `RewriteTransformInvalid` | 400 | A history rewrite's transform threw, asked for a salt without a `rewriteKey`, or made a payload its schema does not encode | Fix the transform, or pass the key |

## Update a device or a hub

The two sides speak different versions. Deploy hubs first, then update devices.

| Error | HTTP | When | What to do |
|---|---|---|---|
| `ProtocolTooOld` | 426 | The device speaks a sync protocol older than the hub answers; `minimum` is the oldest it does | Update the app |
| `ProtocolTooNew` | 400 | The device speaks a sync protocol newer than the hub knows; `maximum` is the newest it does | Deploy the hub |
| `DeprecatedEventSubmitted` | 400 | A submitted chain holds an event of a tag the hub's registry deprecates, and the device's registry knows it | Update the app to stop recording it |
| `SocketMessageUnknown` | 400 | A unit's socket sent a message of another protocol version, or an event of a tag the client's registry does not declare | Update the client, or deploy the unit |

## Refuse the data: an event or a chain is malformed

What was sent breaks a rule of the store or of admission. Do not send it again as it is: a device parks the chain,
a hub keeps its verdict, an import stops.

| Error | HTTP | When | What to do |
|---|---|---|---|
| `BacklinkMissing` | 400 | An event lacks a backlink its tag requires from the revision it was recorded at | Record the backlink |
| `BacklinkTagInvalid` | 400 | A backlink names an event of a tag the registry does not declare for that key | Link an event of the declared tag |
| `CausalParentMissing` | 409 | A backlink names an event that is neither stored nor earlier in the same chain | Append the parent first |
| `ContentAddressMismatched` | 400 | An event's content does not hash to the id it claims | Drop the event: it was changed |
| `PayloadNotCanonical` | 400 | A payload has no canonical form (U+0000, a lone surrogate, a non-finite number) | Change the value |
| `PathAgreementViolated` | 409 | Two backlink paths of an event reach different events, which its tag's `agree` forbids | Link events that agree |
| `SegmentRefused` | 400 | `Import.run`: a segment is malformed, out of place or disagrees with its footer | Import an export this library wrote, whole |
| `ChainMalformed` | 400 | A submitted chain backlinks a later event, the batch's chains depend on each other in a cycle, or a chain id appears twice | Fix how the device builds its batch |
| `ChainRefused` | 400 | The hub's check or the application's (`Admission.refused`) refused an event of a chain | Show `reason`; the chain is not accepted |
| `ChainTooLarge` | 413 | One chain is larger than any batch may be | The client parks it |
| `DependencyRefused` | 409 | A submitted chain depends on a chain of the batch that the hub refused | It fails with the chain it follows |
| `ParentUnavailable` | 409 | A submitted event's backlink names an event the hub does not hold, or one outside the author's standing | Do not tell the two apart; sync the parent first |
| `ReplicatedEventRejected` | 502 | The store refused an event the remote served; `reason` is the store's tag | Stop the stream and report the remote |
| `ReplicationUnsupported` | 422 | A stream descriptor needs something the RPC surface does not offer | Use a descriptor the surface supports |

## Fix a projector's handler

A projector found one event its handler cannot take. Retrying gives the same failure.

| Error | HTTP | When | What to do |
|---|---|---|---|
| `ProjectorEventPoisoned` | 500 | A projector's bisection isolated one event whose handler or writes fail on their own | Fix the handler, or skip the event |

## Decide what the hub quarantined

An operator accepts or rejects what the hub held back.

| Error | HTTP | When | What to do |
|---|---|---|---|
| `ParentStillQuarantined` | 409 | A quarantined event cannot be accepted while a parent of it is still quarantined | Accept the parent first |
| `QuarantinedEventNotFound` | 404 | A hub command named an event the quarantine does not hold | It was already decided, or never held |

## Stop the deploy or the rewrite

A check before a change goes live found it unsafe. Nothing was deployed or replaced.

| Error | HTTP | When | What to do |
|---|---|---|---|
| `DeployRefused` | 409 | The deploy gate refused a deploy; `findings` holds each: a broken rule lock, an unaccepted lint finding, an incompatible registry, stranded devices | Fix each finding, or accept it in the baseline |
| `RewriteEventsMismatched` | 409 | `Rewrite.verify`: the rewritten store misses an event of the plan, holds an extra one, or holds one that does not hash to its id | Apply the plan again to an empty copy |
| `RewriteAnswerChanged` | 409 | `Rewrite.verify`: a query's answer over the rewritten store differs from the original's | Change the rewrite, or the query reads what it changed |
