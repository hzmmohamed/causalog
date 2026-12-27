# Sync protocol, version 9

**Status:** normative, 2026-12-16 (todos SP01, T12, T44b, RW02, T51, I05, SEC02 and TM02, issue #350, decisions DR-21, DR-22, DR-23, DR-24,
DR-25, DR-26 and DR-27,
`docs/architecture/evolution.md` §3 and §5). Version 1 was the wire as it was when this document was first
written; version 2 (T12, PR122) fixes how `SubmitBatch` results pair with chains (section 5) and removes
`IsProcessed` and `DuplicateChainError`; version 3 (T44b, PR132) renames `deviceId` to `origin` (DR-25); version 4
(RW02, PR141) adds the alias map of the hub's history rewrites: the handshake announces its version (section 4)
and `FetchAliases` serves it (section 15); version 5 (T51, PR142) adds the hub's backup-safe watermark to
`Handshake` and `SubmitBatch` answers (section 5.1); version 6 (I05, PR138) adds admission's `AuthorMismatch` and
`AuthoringClassRefused` chain errors (section 9.2); version 7 (SEC02, PR145) adds admission's `ParentUnavailable` and
`PathAgreementFailed` chain errors and names the budget a refused batch is over (section 5.2); version 8 (TM02,
PR146) adds the hub's flag on an admitted event claimed before the device's last sync, beside the `ClockAhead`
quarantine (section 5.3); version 9 (#350) adds the hub's chain budgets to `Handshake`'s answer, so a device
splits its chains by its hub's budgets (section 4). A hub answers versions 8 and 9 (section 3); what version 8
differs in is in section 13. Versions 1 to 7 have left the window;
version 1's known defects stay in section 11.

**Why it is written down.** A device and a hub are deployed separately and live for years: a phone that has not
updated for months must either sync or be told to update, never be misread. Until now the wire was defined by
what `SyncProtocol.ts`, `SyncRpc.ts` and `SyncPorts.ts` happened to encode, with no version anywhere. This
document is the definition; the code and its recorded traffic follow it.

**How it changes.** Every change to the wire (a member added, removed or renamed, a meaning changed, an RPC or
an error added) edits this document, adds a row to the version history (section 12), and bumps the protocol
version in the same pull request; the previous version's recorded traffic stays and must still replay (section
10). Several todos of milestone 0.2 are such changes: T12 (result pairing), SC07, P08, BL09, I12, PD04, and T44b's
renames (DR-25). SEC02's verdicts and quarantine (PR140) used the `quarantined` verdict version 2 already
defined and every device since reads, so they needed no new version (section 5).

The key words **must**, **must not** and **may** are used as in RFC 2119.

## 1. Roles and transport

- A **device** holds a store whose locally written events are pushed to a hub and which pulls events from it.
  A **hub** holds the shared store; it verifies and stores what devices push and serves what they pull.
- The transport is **Effect RPC** (`effect/rpc` of `effect` 4.2.1) over HTTP: the device sends RPC request
  messages in the body of an HTTP `POST` to an endpoint the host chooses, serialized as JSON (Effect's
  `RpcSerialization.json` or `ndjson`, the host's choice; both carry the same messages). The HTTP path,
  authentication scheme and TLS are the host's.
- A **request message** is
  `{ "_tag": "Request", "id": <string>, "tag": <RPC name>, "payload": <the RPC's request>, "headers": [[name, value], …] }`
  (Effect may add `traceId`, `spanId`, `sampled`). The **response message** for it is
  `{ "_tag": "Exit", "requestId": <the request's id>, "exit": <exit> }`, where `exit` is either
  `{ "_tag": "Success", "value": <the RPC's response> }` or
  `{ "_tag": "Failure", "cause": [ { "_tag": "Fail", "error": <a typed error> } | { "_tag": "Die", "defect": … } | … ] }`.
  A typed error (section 9) arrives as a `Fail` reason; a `Die` reason is a hub bug and carries no contract.
- **Headers** travel inside the request message's `headers` (not only as HTTP headers), so they reach the hub
  whatever the transport:

  | Header | Value | Sent on | Meaning |
  |---|---|---|---|
  | `x-causalog-protocol` | the protocol version, decimal (`"9"`) | every RPC but `Handshake` | the version the device speaks; refused outside the window (section 3) |
  | `x-causalog-rpc` | `"effect4"` | every RPC (application clients) | asks a hub that also serves Effect 3 clients for the Effect 4 failure envelope; this library's hub does not read it. The default name (`RPC_PROTOCOL_HEADER`, DR-25); a host whose server reads another name sends that one. Not part of the version: renaming it changed no shape |
  | the host's credentials | the host's (`authorization: Bearer <token>` with `layerAuthentication()`) | every RPC | read by the hub's authentication middleware; a caller without valid credentials is refused with `SyncAuthDenied`, and one whose credentials could not be checked (the identity provider out of reach) with `AuthenticationUnavailable` |

- Every RPC is behind the authentication middleware. Which refusal a request gets when both authentication and
  the version would refuse it is not specified (versions 1 to 3).

## 2. Encoding

All messages are JSON (RFC 8259). In the shapes below:

- **Timestamps** are strings in ISO 8601 UTC, as `Date.prototype.toISOString` writes them
  (`"2026-01-01T00:00:00.000Z"`): millisecond precision, `Z`.
- **Event ids** are strings: the 56-character multibase id of `docs/spec/event-id.md` §1 (`"b"` and 55 lowercase
  base32 characters). A receiver re-derives the id from the event's content and does not trust the sender's.
- **Chain ids** are UUID strings (`8-4-4-4-12` hexadecimal; any version is accepted, devices write version 7).
- **Payloads** are the event's payload **as encoded by the writer's registry and hashed into its id**
  (`event-id.md` §2, §6): any JSON value, sent exactly as stored, never decoded and re-encoded on the way.
- **Optional members** may be absent; a sender may also write `null` for an optional member that has no value
  (version 1 hubs do, for example `nextCursor`), and a receiver must read `null` as absent.
- **Unknown members** of an object are ignored by the receiver. Unknown `_tag` values in a union are a decode
  failure.
- **Numbers** are JSON numbers; counts and versions are non-negative integers.

## 3. Versions and the support window

- The protocol version of this document is **10**. Code exports it as `PROTOCOL_VERSION`, and the oldest version
  a hub of that code answers as `MINIMUM_PROTOCOL_VERSION` (`SyncProtocol.ts` of `@causalog/sync`).
- **The window.** A hub answers the **current and the previous** protocol version: `MINIMUM_PROTOCOL_VERSION` is
  `PROTOCOL_VERSION - 1`, and never less than 1. Version 10 is the one exception (DR-21, as amended for X-4, DR-83): its
  window is `[10, 10]`, since a version 9 device cannot read the storage errors that replaced
  `PersistedStorageError`, and no adapter answers it.
- **Hubs deploy first.** A hub at version N answers devices at N and N-1, so devices update after their hub.
- **Refusals.** A version below the window is refused with `ProtocolTooOld { minimum }` (the device shows
  "update required"); a version above it with `ProtocolTooNew { maximum }` (the hub is behind; a deployment
  fault). Both are final for that build of the device: retrying does not help.
- **Where the version travels.** In `Handshake`'s body (`protocolVersion`), and in the `x-causalog-protocol`
  header of every other RPC. A hub must check the header on every RPC but `Handshake`: a missing header, or one
  that is not a decimal integer, is read as older than every version and refused with `ProtocolTooOld`. So a
  device that skipped the handshake cannot slip through.
- **What the version means.** The hub answers a request in the version the request names, using the shapes this
  document (or its previous version) gives for it.

## 4. `Handshake`

Opens a session. A device should send it before any other RPC, and must send the version it names here in the
header of the others.

Request:

```json
{
  "protocolVersion": 9,
  "registry": {
    "fingerprint": "bciqdriqqxxyunkjlzmervibvha53ayy2nffwuco34xfrmnoz55tpm3y",
    "revisions": { "BookAdded": 0, "BookLoaned": 0, "BookReturned": 0, "MemberRegistered": 0 }
  },
  "idFormat": 1,
  "origin": "phone-1"
}
```

| Member | Value |
|---|---|
| `protocolVersion` | the protocol version the device speaks |
| `registry.fingerprint` | the device registry's fingerprint: a multibase SHA-256 of the registry's description (tags, payload revisions, backlinks, deprecations), independent of registration order (`Registry.fingerprint`) |
| `registry.revisions` | an object from each tag the device's registry knows to the index of its current payload revision (0 for a tag never revised) |
| `idFormat` | the event id format version the device writes (`event-id.md` §7; 1) |
| `origin` | optional: a non-empty name of the device or replica |

Response:

```json
{
  "protocolVersion": 9, "minimumVersion": 8, "hubInstance": "0190f3a2-…", "serverTime": "2026-12-14T10:00:00.000Z",
  "aliasVersion": 1, "backupSafe": "{\"v\":1,\"kind\":\"seq\",\"seq\":41}",
  "budgets": { "chainEvents": 2000, "chainDepth": 64 }
}
```

| Member | Value |
|---|---|
| `protocolVersion` | the version the session speaks: the request's version |
| `minimumVersion` | the oldest version this hub answers |
| `hubInstance` | an opaque id of the hub instance: from version 5, the hub store's instance id unless the host gives its own (`SyncHubInstance`). A restore of the hub's store from a backup changes it (section 5.1); a host that gives its own must change it then too |
| `serverTime` | the hub's clock |
| `aliasVersion` | version 4: the hub's alias-map version, the number of history rewrites its store holds (0 for none). Absent in a version 3 answer |
| `backupSafe` | version 5: the hub's **backup-safe watermark**, a hub position (a string, opaque to the device but ordered within one `hubInstance`; the shape of a hub commit token's `position`) at or below which every event the hub stored is in every backup of it (section 5.1). Absent from a version 4 answer, and when the hub could not read it |
| `budgets` | version 9: the hub's **chain budgets**, `{ "chainEvents", "chainDepth" }`: the most events it admits in one chain, and the most in-chain ancestors on any path to an event of a chain (section 5, step 1). The hub's own where its host gave them (`Admission.make`'s `budgets`), else the defaults (2,000 and 64). Absent from a version 8 answer |

**The alias map (version 4).** A history rewrite (`docs/architecture/evolution.md` §5) gives some events new
ids; the hub keeps every old id resolvable (its store's alias table). A device whose own alias-map version (the
rewrites its store holds) is below the hub's fetches the rewrites it lacks with `FetchAliases` (section 15) and
applies each, oldest first, **before it pushes or pulls**: it rewrites the events it holds by the same
deterministic plan when it has the rewrite's transform, and otherwise takes the hub's new events (`FetchEvent`)
and re-hashes its own events below them. Either way it records the rewrite under the hub's id, so its version
then equals the hub's. Events it authored and has not pushed keep their sync state under their new ids and are
pushed under them. A device that pushed an event under an old id the hub no longer holds would be refused as an
event with a missing parent; applying the map first is what prevents it.

**The chain budgets (version 9, #350).** A device must not send a chain over the budgets its hub announced in the
session's handshake: a chain over them goes as consecutive chains within them, each after the one it continues
(section 5, step 1). A device that learned no budgets (it sent no handshake, or the answer was version 8's) splits
by the defaults. Before version 9 a device split by the defaults only, so a hub configured with lower chain
budgets refused a long chain whole (then `BatchTooLargeError`) on every resend. Since hubs deploy first, a hub that
lowers its chain budgets still refuses such chains from version 8 devices until they update.

Errors: `ProtocolTooOld`, `ProtocolTooNew` (section 9).

**What the hub does with `registry` (EV02, PR144; `architecture/evolution.md` §2 rules 1 and 4).** These members
are normative for registry skew. A handshake that names an `origin` has its `registry` (`fingerprint` and
`revisions`) kept by the hub as that device's **presented** registry: a claim, which judges nothing. At the
device's next acknowledged sync (a `SubmitBatch` from that `origin` with at least one chain stored) the hub
**records** it, but only forward: a presented registry replaces the recorded one when no tag's revision in it is
lower than the recorded one's and it knows every deprecation the recorded one knew (a fingerprint the hub knows
no build of is taken to know every deprecation); otherwise the recorded registry stays, seen again. The hub
judges the device by what it recorded, never by what it presents:

- **Deprecated tags (rule 4).** An event of a tag the hub's registry deprecates is refused, with
  `DeprecatedEventSubmitted { chainId, eventId, tag }` (section 9.2),
  when the build the device's recorded fingerprint names deprecates that tag, or when the hub knows no build of
  that fingerprint (the hub's own registry and the published builds it is given are known). It is accepted from a
  device whose recorded build predates the deprecation, and from a device the hub has recorded no registry for.
- **Deploys (rule 1).** The recorded registries of devices seen recently (30 days by default) are what a deploy's
  gate checks a new hub registry against (`Graph.gate`'s `devices`); a fingerprint of no published build is
  ignored there.

The hub reads neither `idFormat` nor, beyond keeping the presented registry, `origin`; they are carried so that
later versions can act on them (I12: device keys) without a new handshake shape. A failure to keep the
presented registry does not fail the handshake.

## 5. `SubmitBatch`

Pushes chains of events from a device to the hub.

Request:

| Member | Value |
|---|---|
| `chains` | an array of chains (below) |
| `origin` | a non-empty string naming the device (version 2, which has left the window: `deviceId`) |
| `authzMetadata` | optional: an object of the application's authorization data, opaque to the protocol |
| `pendingEventCount` | optional: how many events the device still has to push (telemetry) |
| `lastSyncedAt` | optional timestamp: when the device last synced (telemetry) |

A **chain** is a set of events a device wrote together, in topological order:

| Member | Value |
|---|---|
| `chainId` | a chain id, made by the device; names the chain's result. Unique within a batch |
| `origin` | a non-empty string, the device that made the chain (version 2, which has left the window: `deviceId`) |
| `createdAt` | timestamp |
| `events` | an array of events (below), each backlink inside the chain pointing to an earlier event of it |

An **event**:

| Member | Value |
|---|---|
| `id` | event id |
| `tag` | non-empty string |
| `payload` | the encoded payload (section 2) |
| `backlinks` | an object from backlink name to the parent's event id |
| `occurredAt` | timestamp; the id hashes it in milliseconds |
| `rev` | optional: the index of the payload revision the writer encoded with (`event-id.md` §2) |

Response:

| Member | Value |
|---|---|
| `results` | an array with **one result per chain, in the request's order** |
| `serverTime` | the hub's clock |
| `hubInstance` | version 5: the hub instance, as `Handshake` answers it (section 4) |
| `backupSafe` | version 5: the hub's backup-safe watermark after the batch, as `Handshake` answers it (section 5.1); absent when the hub could not read it |

A **result**:

| Member | Value |
|---|---|
| `chainId` | the chain's id, as sent |
| `verdicts` | an array of `{ "eventId", "verdict", "reason"?, "flag"? }`, one per event of the chain the hub decided on: `verdict` is `"admitted"` (stored, or already held), `"quarantined"` (held apart and not served) or `"refused"` (not stored); `reason` an optional string; `flag` (version 8), on an admitted event only, the hub's flag on it: `"older than last sync"` (section 5.3) |
| `token` | optional: the **hub commit token** `{ "position": <string> }`, present when events were admitted: the hub store's position after them, opaque to the device. The device keeps it for those events in place of its local one |
| `error` | optional: the chain error (section 9.2) when the chain was not stored, or, beside the verdicts, the first refusal's error when some of its events were refused |

So a result is one of:

- **judged**: one verdict per event, each `admitted`, `quarantined` or `refused`; a `token` when an event was
  admitted; the first refusal's `error` when an event was refused (a chain whose every event is admitted is
  **stored**: every event `admitted`, a `token`, no `error`);
- **refused for good**: every event `refused` (its `reason` is the error's `_tag`), and the final `error`;
- **not processed now**: no verdicts, and a retryable `error` (`StorageUnreachable`, `StorageBusy` or
  `DependencyPending`); the device sends the chain again.

**Verdicts are per event** (SEC02, `threat-model.md` §3). An event's descendants in the submission (in its chain or
in a later chain of the batch) follow it: a descendant of a refused event is refused with its `reason`, a
descendant of a quarantined event is quarantined (`reason`: `parent <id> is quarantined`), and answered as its
parent is (below, a backlink outside the standing). The admitted events are
stored; a refused event is not; a **quarantined** event is stored on the hub apart from its log, with its reason,
the device's `origin` and when it was received: it is in no read, fold, `FetchEvent` or `FetchByFilter` answer, and
an event pushed later that backlinks it is quarantined too, so it never blocks the device's sync. An authorized
hub command accepts it (it is stored then, at the hub's position of acceptance, and served from then on) or
rejects it (a rejection event is recorded, naming it). A device records a quarantined event `Quarantined` with its
reason, counts it in its sync progress, and does not send it again. Section 5.2 lists every verdict and reason
admission gives; resent, a quarantined event is quarantined again, with its first reason, and answered as at
first.

Hubs before PR140 (versions 2 to 6 until then) answered `admitted` and `refused` only, every verdict of a chain alike; devices of every version
since 2 read every verdict, `quarantined` included, so this needed no new version.

**What the hub does**, per batch:

1. **Budgets** (DR-22, `threat-model.md` §3), before any event is judged. If the batch's chains, encoded as
   compact JSON (each chain's UTF-8 bytes, plus one byte per chain and one for the brackets), are over the hub's
   byte limit (default 8 MiB; devices send at most 4 MiB), or a chain has more events than the hub's chain
   budget (default 2,000), or an event of a chain has more in-chain ancestors on a path than the hub's depth
   budget (default 64), or more events of the batch than the hub's parked budget (default 10,000) wait on a
   missing parent (a backlink to an event neither in the batch nor held by the hub, stored or quarantined), the
   whole call fails with `BatchTooLarge { bytes, chains, budget, limit, count }` (`budget` is `"bytes"`,
   `"chainEvents"`, `"chainDepth"` or `"parkedEvents"`, `limit` its limit, `count` the batch's) and nothing is
   stored. A device splits the batch and sends the halves; a chain alone over the limit never leaves the device
   (`ChainTooLarge`, the device's own verdict, never on the wire). A device of this
   library sends a chain over the chain and depth budgets its hub announced (version 9, section 4; the defaults
   when it learned none) as consecutive chains within them, each after the one it continues.
2. **Order.** Chains are processed in dependency order: a chain whose root event backlinks an event of another
   chain of the batch comes after it. A dependency cycle fails every chain of the batch with
   `ChainMalformed { reason: "dependencyCycle" }`; a second chain with a `chainId` already in the batch fails
   with `ChainMalformed { reason: "duplicateId" }`. Results are answered in the request's order whatever the
   processing order.
3. **Per chain**, in that order: a chain depending on a chain that failed gets `DependencyRefused` (final); a
   chain with an event of a deprecated tag the device's recorded registry knows is refused whole
   (`DeprecatedEventSubmitted`, section 4); a hub that judges callers refuses every chain of a call with no
   authenticated actor (`Unauthenticated`); the chain must be internally valid (backlinks only to earlier events),
   or it fails whole (`ChainMalformed { reason: "backlinkBeforeDefinition" }`). Then **per event**, in chain
   order: an event must keep the canonical-form rules (`event-id.md` §6) and re-hash to its `id` (refused,
   `PayloadNotCanonical` and `ContentAddressMismatched`); **admission's authorship checks**
   (version 6, I05), from the hub's registry: an event whose tag is of authoring class `"hub"` (the default; only the
   hub writes it) is refused with `AuthoringClassRefused`, and an event whose actor backlink (`Registry.define`'s
   `actor`) is not the authenticated caller's principal of its kind with `AuthorMismatched` (a tag the hub does not
   know is left to the store, which refuses it); an event the hub holds already
   is admitted again (one in its quarantine is quarantined again); every backlink leaving the chain must name an
   event the hub holds (refused, `ParentUnavailable`, version 7; quarantined when it names a quarantined event);
   the tag's path agreements (`agree`) must hold, read from the batch and the hub's store (refused,
   `PathAgreementViolated`, version 7); a backlink to an event the hub held must be inside the caller's standing as
   of the device's last acknowledged position (quarantined otherwise, SEC04, and answered as `ParentUnavailable`);
   the write relation the tag declares (`authoring: { device: { relation, at } }`) must hold for the caller at the
   event its backlink `at` names, as of that position, unless that event is in the batch (quarantined otherwise);
   then the application's admission checks (a refusal with no error of its own is `ChainRefused`, with the
   check's `reason`); then, on an event those admitted, `ClockAhead` (section 5.3).
   Descendants follow (above). The
   admitted events are stored, of a tag the backlink allows (`BacklinkTagInvalid`, naming the chain and the event), the quarantined ones
   held apart, and the chain is answered with its verdicts; a chain whose every event is refused fails with the
   first refusal's error. The store's own refusal of an event is final and named by the store's tag
   (`BacklinkMissing`, `PayloadNotCanonical`, `ContentAddressMismatched`, `CausalParentMissing`). A failure to read
   or write the hub's store (including while checking a backlink, and when reading the store's position after the
   events are stored) is the store's failure, by its tag and with none of the store's text: `StorageUnreachable`
   or `StorageBusy`, retryable, or `StorageRejected`, final; never a `Die`.
4. **Resent chains.** Storing is idempotent per event (events are content-addressed), so a chain whose events the
   hub already holds, under the same `chainId` or another, goes through the same checks and is acknowledged:
   its events `admitted`, with a token. The hub keeps no list of chain ids.

**Pairing results to chains.** A device pairs each result with the chain it sent by `chainId`; the request
order is a convenience, not the contract.

A host that takes batches from a queue maps these results to the queue's partial-batch response (section 14).

### 5.1 The backup-safe watermark (version 5, T51)

A hub's store may be restored from a backup that predates events the hub acknowledged; the restored hub lacks
them, and only the devices that wrote them still hold them (`architecture/operations.md` §1).

- **The hub** declares, in every version 5 `Handshake` and `SubmitBatch` answer, its instance (`hubInstance`) and
  its watermark (`backupSafe`): a position at or below the hub store's head that every backup holds (at least the
  point-in-time-recovery window behind the head). It is the host's to say (`Sync.layerHub`'s required `backupSafe`
  option; `BackupSafe.behind({ events })` is the head minus that many sequence numbers). A restore gives the hub a
  new `hubInstance` (the store's instance id changes).
- **A device** records, per synced event, the hub commit token's position it was acknowledged with, and the
  latest watermark of the instance it talks to (a lower watermark of the same instance never moves it back). It
  **must not delete** a synced event (retention, storage classes) unless its acknowledgement is at or below that
  watermark; with no watermark recorded, or no token for the event, it keeps the event.
- **After a restore**, the first answer naming a new `hubInstance` makes the device offer again (send in its next
  `SubmitBatch`es) every synced event it holds whose acknowledgement was not at or below the watermark it last
  recorded; the events that were are in the restored backup and stay below every later watermark. The hub takes
  what it lacks: storing is idempotent per event (section 5), so an event it still holds is acknowledged again.
- A device should send `Handshake` when it connects, so that it learns of a restore even with nothing to push.

Errors of the call: `BatchTooLarge`, `ProtocolTooOld`, `ProtocolTooNew`, `SyncAuthDenied`. Admission's refusals
are per chain.

### 5.2 Admission's verdicts and reasons (version 7, SEC02)

Every verdict admission gives an event, with its `reason` and the chain error a refusal carries, in the order the
hub checks (`docs/architecture/threat-model.md` §3). The first check that settles an event gives its verdict; an
event none settles is `admitted`. Whole-batch refusals (budgets, section 5 step 1) and whole-chain refusals
(`DeprecatedEventSubmitted`, `Unauthenticated`, `ChainMalformed` for the chain's structure) come before these.

| Check | Verdict | `reason` | Chain error |
|---|---|---|---|
| Canonical form (`event-id.md` §6) | `refused` | `PayloadNotCanonical` | `PayloadNotCanonical { reason, path }` |
| Content address: the event re-hashes to its id | `refused` | `ContentAddressMismatched` | `ContentAddressMismatched { requested, computed }` |
| Authoring class `"device"`, from the hub's registry | `refused` | `AuthoringClassRefused` | `AuthoringClassRefused` |
| Every actor backlink is the caller's principal | `refused` | `AuthorMismatched` | `AuthorMismatched` |
| Already held: in the hub's log | `admitted` | — | — |
| Already held: in the hub's quarantine | `quarantined`, or as first answered | its first reason | as first answered |
| Every parent outside the chain held | `refused` | `ParentUnavailable` | `ParentUnavailable` |
| A parent in the quarantine | `quarantined` | `parent <id> is quarantined` | — |
| Path agreements (`agree`) | `refused` | `PathAgreementViolated` | `PathAgreementViolated` |
| Standing on every backlink to an event the hub held, as of the device's last acknowledged position | `refused` to the device, **quarantined** on the hub (`threat-model.md` §4 row 19) | `ParentUnavailable` | `ParentUnavailable` |
| Write relation at its anchor, as of that position | `quarantined` | `write relation <name> does not hold for the author at <key> <anchor> of <id> as of <position>`, or `… its anchor backlink <key> is not set` | — |
| The application's own checks | as they decide | theirs | theirs, else `ChainRefused` with their `reason` |
| `ClockAhead` (section 5.3), on an event the checks admitted: claimed more than the hub's window ahead of its clock, or backlinking an event held for it | `quarantined` | `ClockAhead` | — |
| A parent in the submission was refused | `refused` | the parent's | the parent's, or `ChainRefused` naming the parent in another chain |
| A parent in the submission was quarantined | `quarantined` (answered as the parent was) | `parent <id> is quarantined` | as the parent's answer |
| A parent (in the submission or held) was quarantined for `ClockAhead` | not followed: its own checks run, then `ClockAhead` as above | — | — |

A backlink to an event outside the author's standing gets exactly the answer a backlink to a missing event gets,
so admission is no existence oracle: the hub holds the first in its quarantine (its reason starts
`ParentUnavailable:` and names the backlink) and does not store the second. A revocation recorded after the
device's last acknowledged position does not count against what it recorded before (catalogue item AC32).
`ClockAhead` (PR146), signatures (0.4) and sidecars (0.4) are later rows.

### 5.3 Recorded time, `ClockAhead` and the flag (version 8, TM02)

An event's `occurredAt` is its **claimed time** (the writer's clock, hashed); the hub's **recorded time** is its own
clock when it stored the event (`persistedAt`), never hashed (`architecture/threat-model.md` §5).

- **`ClockAhead`.** An event the admission checks admitted whose claimed time is more than the hub's window
  (default 5 minutes; `Sync.layerHub`'s `clockAhead` option, `false` for none) ahead of the hub's clock is
  **quarantined**, `reason` `"ClockAhead"`, never refused: `occurredAt` is in the id, so a refused event could
  never be sent again with a corrected time. An event backlinking one held for `ClockAhead` is not a follower: its
  own checks run, and if they admit it, it is held for `ClockAhead` too. The hub **releases** them, parents first,
  once its clock passes their claimed time (before each `SubmitBatch` it judges, or from a fiber of the host's):
  each is stored as `accept` stores it, at the hub's position of release. A hub command may accept one earlier.
  The device recorded the event `Quarantined` (`ClockAhead`) and does not send it again; it learns of the release
  by pulling it. The quarantine itself needs no new version: hubs of every version since 2 could answer it.
- **The flag.** An event far in the past is admitted (devices are offline for days), but an admitted event whose
  claimed time is older than the hub's recorded time of the device's last acknowledged sync carries
  `flag: "older than last sync"` (version 8). The device records it `Synced` with the flag and counts it in its
  sync progress (`reasons`, outcome `Flagged`).

## 6. `FetchEvent`

Reads one event from the hub, as stored.

Request: `{ "eventId": <event id> }`.

Response: `{ "id", "tag", "payload", "occurredAt", "persistedAt", "backlinks", "rev"? }`, the members as for a
pushed event (section 5) plus `persistedAt` (timestamp: when the hub stored it). No ancestor closure travels: the
receiver derives its own from parents it holds.

Errors: `EventNotFound { id }` (no such event, or the caller may not read it: the two are not
distinguished; the core's tag, as a store's `getById` answers it), `StorageUnreachable`, `StorageBusy`, `ProtocolTooOld`, `ProtocolTooNew`, `SyncAuthDenied`.

## 7. `FetchByFilter`

Reads a page of events matching any of a list of filters, with the ancestor closure of the page.

Request:

| Member | Value |
|---|---|
| `filters` | an array of `{ "eventTag": <non-empty string>, "payloadPredicate": <a JSON Logic rule, or true>, "tracesTo": { <ancestor tag>: [<event id>, …] } }`; an event matches a filter when it has the tag, its payload satisfies the predicate, and it descends from every listed ancestor |
| `limit` | the page size; the hub clamps it to an integer in 1..100 (a fraction rounds down; `NaN` is 100) |
| `cursor` | optional: the `nextCursor` of the previous page |

Response:

| Member | Value |
|---|---|
| `events` | up to `limit` events, as `FetchEvent` returns them, in store order; those the caller may not read are left out |
| `totalCount` | the number of matching events from the cursor on, before leaving out unreadable ones |
| `nextCursor` | optional string: the cursor of the next page; absent (or `null`) when this page is the last. Opaque to the device: an encoded store position of this hub |
| `ancestorIds` | the event ids every event of the page descends from, deduplicated, minus the page's own events and those the caller may not read; never clamped |

A cursor that is not one of this hub's positions is a `PositionFromAnotherInstance`; a read the hub's store
could not do now is a `StorageUnreachable` or a `StorageBusy`. Other errors: `ProtocolTooOld`, `ProtocolTooNew`,
`SyncAuthDenied`. An empty `filters` is `FetchFilterMissing`. A read the store rejected fails the call with a
defect that carries no detail.

## 8. `IsProcessed` (version 1 only)

Removed in version 2: a resent chain is acknowledged (section 5), so a device has no need to ask. Version 1 has
left the window, so a hub answers every `IsProcessed` request it lets through with `ProtocolTooNew { maximum: 1 }`
(the RPC ended at version 1). The RPC stays declared, so that a device that calls it gets that answer rather
than an unknown RPC.

## 9. Errors

Every error is a JSON object whose `_tag` names it; the other members are listed here. Optional members may be
absent or `null`.

### 9.1 Errors of a call

The whole call failed; nothing it asked for was done. They arrive as the `Fail` reason of a `Failure` exit.

| `_tag` | Members | RPCs | Meaning | Device's response |
|---|---|---|---|---|
| `ProtocolTooOld` | `minimum: number` | all | the device's version is below the hub's window | update required; final |
| `ProtocolTooNew` | `maximum: number` | all | the device's version is above the hub's | final; the hub must deploy first |
| `SyncAuthDenied` | none | all | no valid credentials (deliberately without detail) | sign in again; not "offline" |
| `AuthenticationUnavailable` | none | all | the hub's identity provider could not be reached, so the credentials were not judged (I03, PR136) | wait and retry: as "offline" (a device of this library reads it as `HubUnreachable`) |
| `BatchTooLarge` | `bytes`, `chains: number`, `budget: string`, `limit: number`, `count: number` | `SubmitBatch` | the batch is over one of admission's budgets, `budget` (section 5, step 1); nothing stored | split and resend |
| `EventNotFound` | `id` | `FetchEvent` | no such event, or not readable by the caller (version 10, #495: the core's tag, as a store answers it) | final for that id |
| `StorageUnreachable` | `message?: string`, `code?: string`, `cause?: any` | `FetchEvent`, `FetchByFilter`, `FetchAliases` | the hub could not reach its store (version 10); the hub sends no detail of its store's | retry later: as "offline" |
| `StorageBusy` | `message?: string`, `code?: string`, `cause?: any` | `FetchEvent`, `FetchByFilter`, `FetchAliases` | the hub's store could not do the read now: a lock, a deadlock, a serialization race (version 10) | retry |
| `PositionFromAnotherInstance` | `storeInstance: string`, `positionInstance?: string` | `FetchByFilter` | the cursor is not one of this hub's positions (version 10) | final for that cursor: page again from the start |
| `FetchFilterMissing` | none | `FetchByFilter` | the request named no filter (version 10, #494) | final: the device's bug |

A read the hub's store rejected (`StorageRejected`: a missing table, a constraint, a syntax error) is not sent:
the call fails with a defect that carries no detail, and the hub logs the cause. Version 10's storage tags are
fixed when the last part of the error rule (#366) merges; until then a later part may add tags beside them.

### 9.2 Chain errors

A chain's `Error` result in a `SubmitBatch` response. The other chains of the batch are unaffected unless they
depend on it.

| `_tag` | Members | Meaning | Retryable |
|---|---|---|---|
| `ChainMalformed` | `chainId`, `reason: "backlinkBeforeDefinition" \| "dependencyCycle" \| "duplicateId"`, `eventIndex?: number`, `eventId?`, `backlinkKey?: string` | the chain's structure is broken: an event backlinks a later one, the batch's chains depend on each other in a cycle, or a second chain of the batch has the same `chainId` | no |
| `ChainRefused` | `chainId`, `eventId`, `reason: string` | a check refused the event `eventId`, or the parent in another chain it follows, with no error of its own (the application's checks, `Admission.refused`); `reason` is the check's | no |
| `PayloadNotCanonical` | `reason: string`, `path: string` | an event breaks the canonical-form rules (`event-id.md` §6): `reason` says how, `path` is the JSON Pointer of the value | no |
| `ContentAddressMismatched` | `requested`, `computed` | an event's content does not hash to its id: `requested` is the id sent, `computed` the content's | no |
| `DependencyRefused` | `chainId`, `dependsOnChainId` | the chain depends on a chain of the batch the hub refused | no |
| `DependencyPending` | `chainId`, `dependsOnChainId`, `retryAfterMs?: number` | the chain depends on a chain of the batch the hub has not processed yet | yes |
| `DeprecatedEventSubmitted` | `chainId`, `eventId`, `tag: string` | admission refused the chain whole: the event `eventId` is of a tag the hub's registry deprecates, and the registry the hub recorded for the device knows it (section 4) | no |
| `Unauthenticated` | none | a hub that judges its callers was sent the chain with no authenticated caller | no |
| `BacklinkTagInvalid` | `eventTag: string`, `backlinkKey: string`, `targetId`, `actualTag: string`, `expectedTags: string[]`, `chainId?`, `eventId?` | the store refused an event whose backlink names an event of a tag it may not point at; the hub sends it with `chainId` and `eventId` | no |
| `BacklinkMissing` | `eventTag`, `backlinkKey`, `rev?: number`, `requiredFrom?: number` | the store refused an event that lacks a backlink its `rev` requires | no |
| `CausalParentMissing` | `id`, `tag?`, `backlink?` | the store refused an event whose parent it does not hold | no |
| `AuthorMismatched` | `chainId`, `eventId`, `tag: string`, `backlinkKey: string`, `principal: string`, `targetId?` | admission (version 6): the event's actor backlink `backlinkKey` names `targetId`, which is not the authenticated caller's `principal` (`account`, `person`, `device` or `service`); an authentication check, not authorization | no |
| `AuthoringClassRefused` | `chainId`, `eventId`, `tag: string` | admission (version 6): the event's tag is of authoring class `"hub"` in the hub's registry (the default), so no device may submit it | no |
| `ParentUnavailable` | `chainId`, `eventId`, `backlinkKey: string`, `parentId` | admission (version 7): the backlink `backlinkKey` names an event the hub does not hold, or one outside the caller's standing as of the device's last acknowledged position; the two are answered alike (section 5.2) | no |
| `PathAgreementViolated` | `violations: [{ eventTag, pathA, pathB, resolvedA, resolvedB }]`, `chainId?`, `eventId?` | admission (version 7): the event breaks a path agreement of its tag: `pathA` and `pathB` reach different events (the store's own refusal, as an append's) | no |
| `StorageUnreachable` | `message?: string` | the hub could not reach its store while judging or storing the chain; the message is the hub's, never its store's | yes |
| `StorageBusy` | `message?: string` | the hub's store could not do the work now | yes |
| `StorageRejected` | `message?: string` | the hub's store refused a statement; the hub logs it and sends none of its text | no |
| `EventNotFound` | `id` | (in the union; not sent as a chain result) | no |

`DuplicateChainError` was version 1's and is gone. `ChainTooLarge { chainId, bytes, maxBytes }` is the device's
own verdict on a chain too large for any batch; it is not on the wire. A chain the device could not send at all
is answered by the device itself with `HubUnreachable`, retryable. Version 10's chain errors were named by the
error rule in #494 (G3b) and #495 (G3c) without a new version (P-1).

Ids in these members are event ids or chain ids as in section 2.

## 10. Recorded traffic

Each version's traffic is recorded as JSON sessions under `packages/sync/src/test/sync-traffic/v<N>/`: one
file per RPC, each a list of `{ rpc, headers, request, response }` exchanges (requests and exits as in section 1)
replayed in order against a fresh hub. CI replays every recorded version the current hub answers (its window,
section 3): each request must still decode, each answer must decode, and each answer must equal
the recorded one apart from the hub's clock and instance (`serverTime`, `persistedAt`, `originalAckTime`,
`hubInstance`) and, for a session of the previous version, the hub's window (`minimumVersion`, and a version
refusal's `minimum` or `maximum`), which moved with the bump. An exchange whose request names a version newer than its session's (a handshake or header
recorded as "too new" when that version did not exist) is replayed and decoded but not compared: it was answered
by the recording hub's window, not by the session's version. A pull request that bumps the version records the
new version's sessions beside the old
(`CAUSALOG_RECORD_SYNC_TRAFFIC=1`, see `SyncTraffic.test.ts`) and removes the directory that left the window.

## 11. Known defects of version 1

Written down so that the version that fixes each is visible in the history. D1, D2 and D3 are fixed in version
2. Version 1 left the window with version 3: a hub refuses it with `ProtocolTooOld`, as every version below the window.

- **D1. Results are not paired with chains by position.** `results` is in the hub's processing order (dependency
  order, section 5), while today's device client (`pushOnce`) pairs `results[i]` with the i-th chain it sent. A
  batch in which a chain depends on a later one acknowledges the wrong chains on the device. `AuthorizationError`
  results carry no `chainId`, so they cannot be paired by id either. Fixed in version 2 (T12, PR122): results in
  the request's order, each with its `chainId`.
- **D2. Deduplication is per hub process.** `DuplicateChainError` and `IsProcessed` answer from memory the hub
  process keeps; after a restart, or behind several hub processes, a resent chain is processed again (its events
  are content-addressed, so nothing is stored twice, but it is acknowledged again). Fixed in version 2: the hub
  keeps no chain ids; a resent chain is acknowledged by its events, which the store holds.
- **D3. The device treats `DuplicateChainError` as a refusal**, not as an acknowledgement as version 1 says it
  should. Fixed in version 2: `DuplicateChainError` is gone; a resent chain's events are `admitted`.
- **D4. `PersistedStorageError` is both a read failure and a bad request** (`FetchByFilter` with no filter or a
  foreign cursor): a device cannot tell "retry" from "never". Still open in version 2 (SEC02); fixed in version
  10 (#366): a foreign cursor is `PositionFromAnotherInstance`, a read failure `StorageUnreachable` or
  `StorageBusy`, and a missing filter (#494) `FetchFilterMissing`.

## 12. Version history

| Version | Date | Pull request | Change |
|---|---|---|---|
| 1 | 2026-12-13 | PR113 (SP01) | The wire as it was, written down; `Handshake` added; the version header on every other RPC; `ProtocolTooOld` and `ProtocolTooNew` |
| 2 | 2026-12-13 | PR122 (T12) | `SubmitBatch` results in the request's order, each `{ chainId, verdicts, token?, error? }` with per-event verdicts (`admitted`, `quarantined`, `refused`) and the hub commit token; a resent chain acknowledged; `DuplicateChainError` and `IsProcessed` removed; `ChainTooLargeError` off the wire; store failures while checking backlinks or after storing are retryable `SyncPersistenceError` |
| 3 | 2026-12-13 | PR132 (T44b) | `deviceId` renamed `origin`, in `SubmitBatch`'s request and in each chain (DR-25); version 1 leaves the window, with `DuplicateChainError`, version 1's `SubmitBatch` answer and `IsProcessed`'s answers (`IsProcessed` is refused with `ProtocolTooNew { maximum: 1 }` while version 2 is in the window). The sync code moves to `@causalog/sync` |
| 4 | 2026-12-13 | PR141 (RW02) | The alias map of the hub's history rewrites (DR-24): `Handshake`'s answer carries `aliasVersion`, and `FetchAliases` serves the rewrites after a device's version (section 15); version 2 leaves the window, with its `SubmitBatch` adapter (`deviceId`); `IsProcessed` stays declared while version 3 is in the window |
| 5 | 2026-12-14 | PR142 (T51) | The backup-safe watermark: `Handshake` answers `backupSafe`; `SubmitBatch` answers `hubInstance` and `backupSafe` (section 5.1); `hubInstance` is the hub store's instance id by default, so a restore changes it. Version 3 leaves the window; `IsProcessed` stays declared while version 4 is in it |
| 6 | 2026-12-14 | PR138 (I05) | `AuthorMismatch` and `AuthoringClassRefused` join the chain errors (section 9.2): admission refuses an event whose actor backlink is not the caller, or whose tag is of authoring class `"hub"` (section 5). Version 4 leaves the window; `IsProcessed` stays declared while version 5 is in it |
| 7 | 2026-12-14 | PR145 (SEC02) | Admission's checks and budgets (section 5.2): `ParentUnavailable` (for `MissingParentError`, and for a backlink outside the standing, which the hub quarantines) and `PathAgreementFailed` join the chain errors; the write relation's quarantine; `BatchTooLargeError` names the budget (`budget`, `limit`, `count`): events a chain, depth inside a chain, parked events, bytes (the hub's default 8 MiB). Version 5 leaves the window; `IsProcessed` stays declared while version 6 is in it |
| 8 | 2026-12-14 | PR146 (TM02) | `ClockAhead` quarantines an event claimed ahead of the hub's clock and releases it when the clock passes (section 5.3); an admitted event's verdict may carry `flag: "older than last sync"`. Version 6 leaves the window; `IsProcessed` stays declared while version 7 is in it |
| 9 | 2026-12-16 | #350 | `Handshake`'s answer carries the hub's chain budgets, `budgets: { chainEvents, chainDepth }` (section 4), and a device splits its chains by them, not by the defaults. Version 7 leaves the window; `IsProcessed` stays declared while version 8 is in it |
| 10 | 2026-12-23 | #366, #494, #495 | `PersistedStorageError` splits: `StorageUnreachable` and `StorageBusy` are sent (section 9.1), a rejected statement is a defect with no detail, and a foreign cursor is `PositionFromAnotherInstance`; `MissingParentError` is gone. The window is `[10, 10]` (DR-21's exception, DR-83): versions 8 and 9 leave it, with their adapters. #494 (G3b) names the chain errors by the error rule (section 9.2): `ChainValidationError` splits into `ChainMalformed`, `ChainRefused`, `PayloadNotCanonical` and `ContentAddressMismatch`; `PendingDependencyError` into `DependencyRefused` and `DependencyPending`; `AuthorizationError` into `Unauthenticated` and `DeprecatedEventSubmitted`; `SyncPersistenceError` into the store's own tags, sent without the store's text; `PathAgreementFailed` merges into `PathAgreementViolated`; `BatchTooLargeError` becomes `BatchTooLarge` (its `budget`, `limit` and `count` required, `maxBytes` gone); an empty `FetchByFilter` is `FetchFilterMissing`. #495 (G3c) names the core's tags the protocol carries by the rule: `ContentAddressMismatch` becomes `ContentAddressMismatched`, `MissingCausalParent` `CausalParentMissing`, `AuthorMismatch` `AuthorMismatched`; `BacklinkTagMismatchError` merges into the store's `BacklinkTagInvalid` (with `chainId` and `eventId`), and `EventNotFoundInRemoteError { eventId }` into the core's `EventNotFound { id }`. The tags are fixed when #366's last part merges |

## 13. Version 9 left the window

Version 10's window holds version 10 alone (section 3): a hub of version 10 refuses versions 8 and 9 with
`ProtocolTooOld { minimum: 10 }`, and their adapters (version 8's answer without `budgets`, version 7's verdicts
without `flag`, version 6's errors) are gone from the code.

## 14. Hosts

What a host that serves or calls the sync RPCs must know beyond the shapes above. None of it changes the wire.

- **Errors of the middlewares.** The authentication and version middlewares' errors (`SyncAuthDenied`,
  `AuthenticationUnavailable`, `ProtocolTooOld`, `ProtocolTooNew`) are declared on the middlewares, not repeated in each RPC's own error
  schema; a handler may fail with them directly (Effect 4.1.3), as `IsProcessed` does. The JSON on the wire is
  the same `Fail` reason either way (section 1).
- **Requests rejected before dispatch.** A request the hub cannot decode (an unknown RPC, a payload or headers
  that do not decode) is refused by Effect RPC before any handler runs, so neither the handlers nor the
  middlewares see it. A host that wants to know (a device sending what this hub cannot read) passes
  `onInvalidRequest` to `RpcServer.make` (Effect 4.2.0), which is called with each such request.
- **Batches from a queue.** A host that receives `SubmitBatch` requests through a queue (one message per chain
  or per batch) maps the per-chain results (section 5) to the queue's partial-batch response, pairing by
  `chainId`: a **stored** or **refused-for-good** chain is acknowledged (its message is done); a chain with **no
  verdicts and a retryable `error`** is reported as failed, so that the queue redelivers it. An error of the whole
  call (`BatchTooLarge`, the middlewares' errors) fails every message of the batch: `BatchTooLarge` and
  a store failure are retried (a batch too large split first), the version and authentication refusals are not.
- **The caller and telemetry.** The hub's authentication middleware (`layerAuthentication()`, over the core's
  `Authentication` port; I03) provides the caller as `Authenticated` (`SyncCaller`) and as the library's `Actor`;
  the hub hands the actor only to the host's own functions (`Sync.layerHub`'s `admit` and `receive`, SEC04). After each
  `SubmitBatch` the hub records, per `origin`, the highest position it acknowledged; admission judges the device's
  next batch as of it. A `SubmitBatch` span
  carries the batch's attributes under a prefix, `causalog.sync` by default (`SyncSpanPrefix`; DR-25), and
  `enduser.id` when the actor has an account. Neither is on the wire.
- **Registry skew within version 3.** EV02 (PR144) made the handshake's `registry` normative (section 4) without a
  new version: no member was added, removed or renamed, and the refusal it brings is an `AuthorizationError`,
  which every version 3 device decodes. A device that never sends a handshake with its `origin` is judged as
  having no recorded registry.
- **`AuthenticationUnavailable` within version 3.** PR136 (I03) added it to the authentication middleware's
  errors without a new version: a device of version 3 that predates it cannot decode it and reads the answer as
  no answer (`HubUnreachable`), which is the response the error asks for (wait and retry). The shapes of every
  RPC are unchanged.
- **Store transactions and the pool.** The hub stores each chain in one store transaction
  (`insertReplicatedEvents`, SC01): one append lock, one parents read, one multi-row insert, one commit; a chain
  longer than 500 events (the device's `maxEventsPerBatch`) goes in slices of 500, each stored whole or not at
  all. A chain's transaction holds one connection, and the chains of a batch are stored one at a time, so a hub
  function (one execution, one request at a time, as on a serverless or per-execution pool) needs a Postgres
  pool of **2 connections**: the chain's transaction, and the reads around it (the admission and receive
  functions' reads, the head read). A host serving `n` requests at once on one pool sizes it at `n + 1`; the
  append lock serialises their commits whatever the pool's size.
- **Devices.** This library's device side calls the hub through one port, `Hub` (`handshake`, `submit`,
  `fetchEvent`, `fetchByFilter`, `fetchAliases`); `Rewrites.follow` (`@causalog/sync/device`) is the session
  opening of section 4 (the handshake, then the alias map); `HubClient.rpc(client, { origin })` (`@causalog/sync`) implements it over an RPC client of
  `EventSyncRpcs` whose middlewares send the version header and the host's credentials. `submit` splits chains
  into batches under the byte limit (section 5) and treats an answer that does not decode as no answer; it
  returns the last answered batch's watermark with the results. `handshake(request)` (`@causalog/sync/device`)
  sends `Handshake` and records the watermark on the device's store (`SyncWatermark`: memory, key-value and
  SQLite stores); `PushWorker` sends it before its first push and after each outage when its config names a
  handshake. A Postgres store keeps no watermark: it is a hub's store, and deletes synced events as before.

## 15. `FetchAliases` (version 4)

Reads the hub's history rewrites after the first `after` (the device's alias-map version), oldest first.

Request: `{ "after": <non-negative integer> }`.

Response:

```json
{
  "version": 1,
  "rewrites": [
    {
      "id": "0193b7e0-…",
      "transform": "DropNoteAuthor",
      "appliedAt": 1765620000000,
      "aliases": [["bafkrei…old", "bafkrei…new"]]
    }
  ]
}
```

| Member | Value |
|---|---|
| `version` | the hub's alias-map version (as in `Handshake`) |
| `rewrites` | the hub's rewrites after the first `after`, oldest first; empty when `after` is at or past `version` |
| `rewrites[].id` | the rewrite's id; a device records the rewrite under it |
| `rewrites[].transform` | the name of the rewrite's transform; a device that has a transform of that name may run it itself |
| `rewrites[].appliedAt` | when the hub applied it, in epoch milliseconds |
| `rewrites[].aliases` | `[old id, new id]` for every id the rewrite changed. A rewrite's aliases name ids of the history it rewrote: an id two rewrites changed appears in both, and resolves through both |

A hub that judges its callers (`Sync.layerHub`'s `receive`) leaves out an alias whose event (the event its new id
stands for now) the caller may not receive, as `FetchEvent` answers such an event as absent.

Errors: `StorageUnreachable`, `StorageBusy`, `ProtocolTooOld`, `ProtocolTooNew`, `SyncAuthDenied`.
