# Sync: `@causalog/sync` and the sync ports in `causalog/internal`

Read at `bfffa9d5`. Entry points and export counts (from `api/causalog-sync.api.md`, `api/causalog.api.md`):

| Entry | Namespaces | Names inside them (counted from `export` lines) |
|---|---|---|
| `@causalog/sync` | `SyncHub`, `SyncProtocol`, `SyncRpc`, `SyncRpcMiddleware`, `WireChain` | 3 + 38 + 3 + 11 + 7 |
| `@causalog/sync/hub` | `Sync`, `Admission`, `Quarantine`, `SyncServer`, `SyncRpcServer` | 5 + 28 + 10 + 20 + 7 |
| `@causalog/sync/device` | `SyncClient`, `PushScheduler`, `Replicator`, `ReplicationStream`, `StreamState`, `Rewrites` | 15 + 17 + 12 + 9 + 21 + 6 |
| `causalog/internal` (`SyncPorts.ts`) | none: about 60 loose names | `Hub`, `SyncQueue`, `SyncInbox`, `SyncStatus`, `SyncWatermark`, `DeviceLedger`, `QuarantineStore`, 15 error classes, the wire schemas |

The API report says 16 declarations. That counts namespaces; the surface a user meets is about 210 names, the
largest in the repository, and the budget in `api/budget.json` does not see it.

## What reads well

- **`Sync.hub({ admit, receive, backupSafe })`** is a sentence, and `backupSafe` being required is right: the
  compiler says `Property 'backupSafe' is missing … required in type 'HubOptions<unknown>'`, and the two values
  to choose from (`SyncServer.backupSafeBehind(n)`, `backupSafeAtHead`) are named in the option's JSDoc.
- **`Admission.make` fails at composition, with a message that names the fix**: `Admission.make: the registry's
  device tags declare write relations not among \`relations\`: PackageScanned (relation "isTheCourier")`.
- **Verdicts are words**: `Admission.admitted`, `Admission.quarantined(reason)`, `Admission.refused(reason)`.
- **`Quarantine.list()`, `.accept(id)`, `.reject(id, reason)`** read aloud, each with a typed failure that says
  what to do (`ParentStillQuarantined`: "Accept the parent first (or reject both)").
- **`HubUnreachable` is kept apart from every verdict**, and its JSDoc says why in one paragraph
  (`packages/causalog/src/SyncPorts.ts:561-569`). This is the best error documentation in the repository.
- **The hub/device split by entry point** matches how the code is deployed, and a phone bundle does not pull
  the hub.
- **The guide page** (`docs-site/guide/sync.md`) states every rule (versions, budgets, time, the watermark) once
  and in order.

## What does not

### 1. The package's contract is exported by an entry called `internal` (SY-1)

`@causalog/sync` imports from `causalog/internal` in 31 places. The entry's header says: "Not public API: no
semver promise covers this entry, it may change in any release, and only the store packages, the Api package and
the testing package of this repository import it" (`packages/causalog/src/internal/index.ts:5-7`). Yet it is
the only home of:

- the ports a device author provides or reads: `Hub`, `SyncQueue`, `SyncInbox`, `SyncStatus`, `SyncWatermark`;
- every error the guide tells the reader to expect: `SyncAuthDenied`, `ProtocolTooOld`, `ProtocolTooNew`,
  `HubUnreachable`, `AuthoringClassRefused`, `AuthorMismatch`, `ChainTooLargeError`
  (`docs-site/guide/sync.md:83, 100, 217, 249`);
- the types in public signatures: `HandshakeRequest` (the `handshake` option of `SyncClient.drainPending`),
  `EventChain`, `StreamSeed`, `HubService` (what `SyncHub.rpc` returns), `QuarantinedEvent` (what
  `Quarantine.list` returns), `LocalTagStats` (what a sync screen renders).

Checked from a scratch file:

```text
import { SyncAuthDenied, HubUnreachable } from "@causalog/sync"
  error TS2305: Module '"@causalog/sync"' has no exported member 'SyncAuthDenied'.
  error TS2459: Module '"@causalog/sync"' declares 'HubUnreachable' locally, but it is not exported.
import { Hub, SyncStatus } from "@causalog/sync/device"
  error TS2459: Module '"@causalog/sync/device"' declares 'Hub' locally, but it is not exported.
```

What this costs:

- **An app cannot show "pending 3, refused 1" without the internal entry.** The offline guide says the phone
  "counts it in its sync progress" (`docs-site/guide/offline.md:61`); that is `SyncStatus.syncProgress`, a
  service whose tag is only in `causalog/internal`. `@causalog/atom` gets around it by importing internal
  itself (`packages/atom/src/QueryAtom.ts`).
- **A second transport cannot be written against a public type.** The `Hub` port is designed for it ("the same
  description runs over any transport that can implement the `Hub` port",
  `packages/sync/src/device/ReplicationStream.ts:7-8`), and its interface is unreachable.
- **An agent reads the word and stops.** "internal" is the strongest "do not import" signal a package can
  give. An agent that obeys it cannot `catchTag("SyncAuthDenied")` with a class; one that does not is
  importing something the header says may change in any release. Either way the published package's semver
  promise depends on an entry that makes none.
- **The semver boundary is fictional.** `@causalog/sync@0.1` works only against the `causalog` whose
  `internal` it was built with, but nothing in either `package.json` can say so beyond a peer range.

The reason given is real: stores must implement the ports without loading the sync package
(`SyncPorts.ts:231-236`). That argues for the ports living in the core, not for the entry being named
`internal`.

### 2. One condition, three error names, by layer (SY-2)

| Condition | Store (root or `./store`) | Sync wire (`internal`) | Device (`./device`) |
|---|---|---|---|
| parent not held | `MissingCausalParent` | `MissingParentError`, `ParentUnavailable` (v7), `PendingDependencyError` | |
| backlink points at the wrong tag | `InvalidBacklinkTag` | `BacklinkTagMismatchError` | |
| path agreement broken | `PathAgreementViolated` | `PathAgreementFailed` | |
| event not there | `EventNotFoundError` | `EventNotFoundInRemoteError` | |
| storage failed | `PersistedStorageError` | `SyncPersistenceError` | `ReplicationStorageError` |
| caller not signed in | `Unauthenticated` | `SyncAuthDenied` | `ReplicationDenied` |
| no answer | `AuthenticationUnavailable` | `HubUnreachable` | `ReplicationUnavailable` |
| too big | | `BatchTooLargeError` (in `SyncProtocol`), `ChainTooLargeError` (in `internal`) | |

Half carry the `Error` suffix and half do not, with no rule: `AuthorMismatch` beside `AuthorizationError`,
`ProtocolTooOld` beside `ChainTooLargeError`. Two base classes are in use inside `SyncPorts.ts` alone
(`S.TaggedError` for 15, `Data.TaggedError` for `HubUnreachable`, so it alone cannot cross the wire, which is
intended but not visible in its name). The wire names are frozen by recorded traffic of versions 7 and 8, so
the `_tag` strings cannot change cheaply; the class names and the device-side re-wrapping can.

`AuthorizationError` is the worst of them. The fixed direction is that synced events are facts and are never
re-authorized; the vocabulary retired "sync authorize" for "admission". The hub's refusal for a backlink
outside the caller's standing is nevertheless `AuthorizationError` (`SyncPorts.ts:118-128`), in the
`SubmitBatch` RPC's error union (`packages/sync/src/protocol/SyncRpc.ts:68`). A reader who knows the design
concludes the hub does authorize after all.

### 3. A replication selection cannot be written with the kit's `Filter` (SY-3)

The model author's filter is `Filter.tag("PackageScanned").tracesTo(shift, { via: "shift" })`. Giving it to
`ReplicationStream.define` fails:

```text
ReplicationStream.define("scans", (p: { shift: ShiftId }) => [
  Filter.tag("PackageScanned").tracesTo(p.shift, { via: "shift" }),
])
error TS2345: … Type 'TagFilter<DefinedRegistry<EventsOf<{ readonly Shipping: { … }' is not assignable to type
  'LineageEventFilter<SealedEventRegistry, string, any, GetLineageRecord<RegistryEvents, string>>'.
    Type 'FilterAnd<…>' is missing the following properties from type 'LineageEventFilter<…>':
    eventTag, payloadPredicate, lineage
```

`define` takes `ReadonlyArray<LineageEventFilter<SealedEventRegistry>>`
(`packages/sync/src/device/ReplicationStream.ts:171-172`): the pre-AE03 leaf type, built with
`makeLineageEventFilter(registry, tag, { lineage: { Tag: [id] } })` from `causalog/store`. So:

- the same package has two filter languages: push selectors take `FilterExpr` (`PushSelector.filter`,
  `PushScheduler.ts:112`), pull selections take a list of old leaves;
- the list is an implicit "any of", which contract rule 3 removed everywhere else ("filters combine only
  through `or` and `and`, never through an implicit list", `packages/causalog/src/Filter.ts:2-3`);
- `Filter.or(…)` is refused too, with the same 600-character error;
- role paths are dropped on the wire ("a seed with a role path fetches a superset",
  `ReplicationStream.ts:134-135`), so a selection that type-checked as `via: "shift"` silently means
  `anyRole`. DR-06 made the path part of the leaf's meaning.

The module's own documentation does not compile. The header example calls `ReplicationStream.define(registry,
"memberLoans", …)` with `seed(registry, "BookLoaned", …)` (`ReplicationStream.ts:10-18`): `define` takes two
arguments (`error TS2554: Expected 2 arguments, but got 3`) and `seed` does not exist. The `@example` on
`define` itself uses `"terminalRoutes"`, `TerminalDocumented` and `RouteDocumented` (`:161-169`): RouteLab's
tags, which DR-17 keeps out of this repository. An agent learns the API from these two blocks first.

### 4. The device side is assembled by hand from six namespaces, with `origin` passed three times (SY-4)

The guide's minimal device (`docs-site/guide/sync.md:58-68`):

```ts
const client = yield* RpcTest.makeClient(SyncRpc.EventSyncRpcs)
const device = Layer.mergeAll(PushScheduler.PushSchedulerLive(origin), SyncHub.layerRpc(client, { origin })).pipe(
	Layer.provideMerge(Kv.layer(registry, { store: ListenableKeyValueStore.memory() }))
)
return yield* SyncClient.drainPending({
	...SyncClient.defaultWorkerConfig,
	deadline: Number.POSITIVE_INFINITY,
	handshake: SyncProtocol.handshakeRequest(registry, origin),
}).pipe(Effect.provide(device))
```

That is a push only. A device that also pulls adds `Replicator.ReplicatorLive`, a `StreamStateStore` (for
which there is no layer: `StreamState.layer` does not exist; the two constructors are
`makeMemoryStreamStateStore` and `makeKVStreamStateStore(kv)`, each an `Effect` to wrap in `Layer.effect`),
`Rewrites.follow({ origin })` before each run, and the two client middlewares. The hub has `Sync.hub`; the
device has no `Sync.device`, although the hub's own example layer carries the device's middlewares because
there is nowhere else to put them (`docs-site/guide/sync.md:52-54`). The registry is passed twice and `origin`
three times (scheduler, RPC hub, handshake); a mismatch between them is not an error anywhere.

Smaller hazards in the same block:

- `deadline: Number.POSITIVE_INFINITY`: an epoch-milliseconds `number` on the Effect clock
  (`SyncClient.ts:446-453`), beside `idleInterval: Duration.Duration` in the same options and
  `PushSchedulerConfig.deadline?: Duration.Duration` (an age, not an instant) in the next namespace. One word,
  two units, two meanings.
- `SyncHealth` reports times as `number | null` epoch milliseconds (`SyncClient.ts:97-110`); `RunStats` uses
  `DateTime.Utc`; `ScopeProgress.oldestPendingAt` is `number | null` again. An Effect user expects
  `Option<DateTime.Utc>` throughout.
- String enums come in three casings: `DrainStop` is `"DONE" | "UNREACHABLE"`, `failureKind` is
  `"Unreachable" | "Storage"`, `PushTier` is `"requested" | "selector"`, `PushWindow._tag` is `"all" |
  "since"`, verdicts are `"Admitted"`.
- `Replicator` reads `StreamStateStore` with `serviceOption`: "With a `StreamStateStore` in context…"
  (`Replicator.ts:194-196`). The dependency is invisible in `Layer<Replicator, never, Hub | SyncInbox>`;
  forget it and every run starts from the beginning, with no error.

### 5. Namespaces that do not contain what they are named for (SY-5)

| Namespace | What a reader expects | What is inside |
|---|---|---|
| `SyncClient` | a client | no `SyncClient`; `SyncWorker`, `SyncWorkerLive`, `drainPending`, `pushOnce`. The file's header spends a paragraph on a `SyncClient` that was deleted (`SyncClient.ts:5-12`) |
| `SyncHub` (root entry) | the hub | the device's client of the hub: `rpc`, `layerRpc` |
| `Sync` (`./hub` only) | both ends | `hub`, `recentRegistries`; importing `Sync` on a device finds nothing |
| `SyncServer` | the server to run | the service behind the handlers; `SyncRpcServer.EventSyncHandlers` is what is served, `Sync.hub` is what is built |
| `StreamState` | a state value | `StreamStateStore` (service), 3 schemas, 8 predicates over `ScopeState` |
| `SyncRpc` | the group | `EventSyncRpcs` (a third word, "EventSync") and two header constants nothing reads (`interface-redundancy.md` §7, still standing) |
| `Admission` | admission | also the receive gate (`Receive`, `receiveAll`) and standing |

The hub itself can be built four ways: `Sync.hub(options)`, `SyncServer.layer(options)`,
`SyncServer.layerTrusted(options)` and the constant `SyncServer.SyncServerLive`
(`packages/sync/src/hub/SyncServer.ts:1869-1886`). The last admits by structure only, with no clock check and
the head as its watermark: the "silent default" the required `backupSafe` exists to prevent, one import away
and named like the production layer.

### 6. Three layer-naming conventions and stuttering names (SY-6)

- `SyncServer.layer`, `SyncServer.layerTrusted`, `SyncHub.layerRpc` (Effect's convention);
- `SyncServerLive`, `SyncWorkerLive(config)`, `PushSchedulerLive(origin)`, `ReplicatorLive` (the Effect 2/3
  `Live` suffix, here sometimes a value and sometimes a function);
- `makeReplicator`, `makeMemoryStreamStateStore`, `makeKVStreamStateStore` (bare constructors, no layer).

Members repeat their namespace: `SyncRpcMiddleware.syncAuthentication`, `.syncBearerClient`,
`.syncCredentialsClient`, `PushScheduler.PushSchedulerLive`, `PushScheduler.defaultPushSchedulerConfig`,
`Replicator.makeReplicator`, `StreamState.makeKVStreamStateStore`. And two exports of one namespace differ
only by the case of their first letter: `SyncRpcMiddleware.syncProtocolClient(version?)` and
`SyncRpcMiddleware.SyncProtocolClient` (`SyncRpcMiddleware.ts:140,146`). The hub half of the same middleware
is `SyncProtocolCheck`, of the other `syncAuthentication()`: four spellings for "this middleware's hub side /
device side".

Service keys follow three schemes: `"@causalog/Hub"`, `"@causalog/SyncServer"`; `"SyncQueue"`, `"SyncInbox"`,
`"SyncStatus"` (bare); `"causalog/SyncMaxBatchBytes"` (no `@`). A bare `"SyncQueue"` collides with any other
library's.

### 7. The retired word "scope" is the device API's main noun (SY-7)

The vocabulary retires "scope" for cone, family and unit
(`docs/decisions/2026-12-domains-and-vocabulary.md:57-59`). The device modules use it about 90 times:
`ScopeState`, `scopeConvergedAt`, `ScopeSelector`, `ScopeProgress`, `ScopeProgressRequest`,
`ScopeProgressResult`, "a declarative, parameterized replication scope". The guide calls the same thing a
"selection" (`docs-site/guide/sync.md:89`), the type is a `ReplicationStreamDescriptor`, its parts are
"seeds", and the push side calls its counterpart a "selector". Five nouns for "the events a device wants".

### 8. Admission's functions are typed more loosely than the registry allows (SY-8)

- **Relation names are not checked.** `Admission.make(registry, { relations: { nope: … }, standing })`
  compiles for a registry whose only declared relation is `isTheCourier`, and so does leaving `relations` out;
  both were checked. The registry's literal carries the names (`authoring: { device: { relation, at } }`), but
  `make` takes `registry: SealedEventRegistry` and infers `Relations` from the object given. The runtime
  message is good; the type could have said it first.
- **`Relation<Actor> = (actor, anchor: string, asOf)`**: the anchor is a bare `string`, not the id of the tag
  the `at` backlink points to.
- **`Receive` answers with a parallel array**: `ReadonlyArray<boolean>`, "in order"
  (`packages/sync/src/hub/Admission.ts:417-420`). A function that filters and returns a shorter array
  type-checks; what the hub then does is not stated.
- **`backupSafeBehind(10_000)` counts sequence numbers** (`SyncServer.ts:165-173`) on an API whose positions
  are opaque, and `ChainAdmitted` carries both `sequence: number` and `position` (`:232-235`).
- **Three shapes of "an event" in one module**: `ReadableNode { id, tag, ancestors }`, `SubmittedEvent`, and
  the stored event; ids are `string` in all three.

### 9. JSDoc that tells history instead of use (SY-9)

Module headers in `./device` are engineering notes: what the code "used to" do, bugs once had, a UI's needs
("on the sync screen", "training mode", "a survey's observations", "a phone in the field":
`StreamState.ts:15-17, 341`, `SyncPorts.ts:670-672`). They are valuable to a maintainer and misleading to an
agent, which reads the first code-shaped thing in a header as the API (finding 3) and the deleted
`SyncClient` as present (finding 5). Only two exports in the package have an `@example`, both wrong.

## Proposed shape

**SY-1: the ports get a public home.** Smallest change that removes the contradiction:

```ts
// before (the only way)
import { Hub, SyncStatus, SyncAuthDenied, HubUnreachable } from "causalog/internal"

// after: a core entry that says what it is, re-exported where it is used
import { Hub, SyncQueue, SyncInbox, SyncStatus, SyncWatermark } from "causalog/sync-ports"
import { SyncError } from "@causalog/sync"               // SyncError.AuthDenied, .HubUnreachable, .ProtocolTooOld
import { SyncStatus } from "@causalog/sync/device"       // re-exported: what a sync screen reads
```

`causalog/internal` keeps only what really has no promise (append planning, DDL hashing, reducer plumbing).

**SY-2: one name per condition; the wire tag stays.**

```ts
// before
Effect.catchTags({ SyncAuthDenied: …, ReplicationDenied: … })      // the same thing, by which call met it
// after: the device surfaces the hub's error, not a re-wrapped one
Effect.catchTag("SyncAuthDenied", …)
// and AuthorizationError → AdmissionRefused (class and docs; `_tag` on the wire unchanged until protocol 9)
```

**SY-3: a selection is a filter.**

```ts
// before
import { makeLineageEventFilter } from "causalog/store"
const scans = ReplicationStream.define("scans", (p: { shift: Id<"ShiftStarted"> }) => [
	makeLineageEventFilter(registry, "PackageScanned", { lineage: { ShiftStarted: [p.shift] } }),
])

// after
const scans = Selection.make("scans", (p: { shift: Id<"ShiftStarted"> }) =>
	Filter.tag("PackageScanned").tracesTo(p.shift, { via: "shift" }))
```

It takes any `FilterExpr` (what `PushSelector.filter` already takes); a filter the wire cannot carry (`ids`,
today; a role path, until protocol 9 carries it) is refused when the selection is made, naming the part.

**SY-4, SY-5, SY-6: `Sync.device`, and one convention.**

```ts
// after
import { Sync } from "@causalog/sync/device"

const device = Sync.device(registry, {
	origin: "courier-phone-17",
	hub: Sync.http("https://events.example.com/rpc", { bearer: token }),   // or Sync.rpc(client) in a test
	push: { selectors: [], holdBack: "2 hours" },                           // was PushSchedulerConfig.deadline
	pull: [scans({ shift })],
	state: Sync.stateInBacking(backing),                                    // or Sync.stateInMemory
})                                                // Layer<Sync.Device, never, Store.Device>

yield* Sync.drain({ within: "25 seconds" })       // was drainPending({ deadline: epochMs, … })
const health = yield* Sync.health                 // Option<DateTime.Utc> fields
```

The modules stay for whoever needs the parts, renamed to what they hold: `SyncClient` → `PushWorker`,
`SyncHub` → `HubClient`, with `layer` / `layerMemory` / `layerKv` and no `Live`, no `make…` twins, no
namespace repeated in a member (`SyncRpcMiddleware.authentication()`, `.bearer(token)`, `.protocol`).
`SyncServerLive` and `layerTrusted` become one explicit `Sync.hubTrusted({ backupSafe })`.

**SY-7.** `ScopeState` → `SelectionState`, `scopeConvergedAt` → `convergedAt`, `ScopeProgress` →
`SelectionProgress`; "seed" stays the wire's word only.

**SY-8.**

```ts
// before
Admission.make(registry, { relations: { assignedCourier: (actor, anchor: string, asOf) => … }, standing })
receive: (actor, { nodes }) => Effect.succeed(nodes.map(() => true))

// after: names and anchor ids from the registry's literal; the gate is a predicate
Admission.make(registry, {
	relations: { isTheCourier: (actor, shift /* Id<"ShiftStarted"> */, asOf) => … },   // missing or extra: a type error
	standing,
})
receive: Receive.where((actor, node) => …)        // or Receive.everything
backupSafe: BackupSafe.behind({ events: 10_000 })
```

**SY-9.** Each public module header becomes: one sentence, one example that is compiled by `pnpm
docs:examples`, the errors. History moves to the architecture documents it came from.

## Ideas

| Id | Idea | Cost | Breaks API? | Confidence | Finding |
|---|---|---|---|---|---|
| SY-1 | Move the sync ports, their errors and the types in public signatures out of `causalog/internal` into a named entry (`causalog/sync-ports`), re-exported by `@causalog/sync` | M | additive, then yes when `internal` drops them | high | 1 |
| SY-2 | One error name per condition across store, wire and device; consistent suffix; rename `AuthorizationError` (class, not wire tag) | M | yes | high | 2 |
| SY-3 | Replication selections take the kit's `FilterExpr`; fix the two non-compiling examples and remove RouteLab's tags now | M (S for the docs) | yes (docs: no) | high | 3 |
| SY-4 | `Sync.device(registry, { origin, hub, push, pull, state })`, with `origin` and the registry given once | L | additive | med | 4 |
| SY-5 | Rename namespaces to their contents (`PushWorker`, `HubClient`); one trusted-hub constructor; drop `SyncServerLive` | S | yes | high | 5 |
| SY-6 | `layer…` everywhere, no `Live`, no stutter, no case-only twins; one service-key scheme (`"causalog/…"`) | S | yes | high | 6 |
| SY-7 | Replace "scope" in the device API with the vocabulary's words | S | yes | med | 7 |
| SY-8 | Type `Admission.make`'s relations and anchors from the registry; `Receive` as a predicate; `BackupSafe.behind` | M | yes | med | 8 |
| SY-9 | Module headers: use first, compiled examples; durations and `DateTime` instead of epoch numbers; one casing for string enums | M | yes (the types) | med | 4, 9 |
| SY-10 | Count names inside namespaces in the API report and budget, so this surface is visible | S | no | high | header |
| SY-11 | Declare `StreamStateStore` in `Replicator`'s requirements (or provide a default layer inside `ReplicatorLive`) | S | yes | high | 4 |

## Where the shipped API diverges from target-api.md

- **§6 `Sync.device({ hub: Sync.http(url), select })` does not exist.** There is no `Sync` on the device, no
  `Sync.http`, no `Selection.cone(courier).upTo(Horizons.of(registry))`. The shipped device is findings 3 and
  4. This is the largest gap between the sketch and any shipped module.
- **§6 `Sync.hub({ authenticate, admit, receive, backupSafe })`**: shipped has no `authenticate`;
  authentication is a separate middleware layer (`SyncRpcMiddleware.syncAuthentication()`) the host must
  remember to provide. A hub built without it compiles as a layer; whether the omission surfaces at
  composition or at the first call was not checked.
- **§6 `Admission.make(registry, { relations, standing })`**: shipped, with `checks`, `published` and
  `budgets` added. `relations: (actor, assignment, asOf)` matches.
- **§6 "A device subscribes to the cones it needs"**: shipped selections are tag-keyed lineage lists whose
  role paths are dropped on the wire, so a "cone" is wider than what the query that uses it reads.
- **§5 "the sync ports are `SyncQueue`, `SyncInbox` and `SyncStatus` (T28)"**, listed with `Sequenced` and
  `Prunable` as capabilities: `Sequenced` and `Prunable` are in `causalog/store`, the three ports in
  `causalog/internal`. DR-15 kept sync outside published entries through 0.1; 0.2 published the package and
  left its ports behind.

## Not verified

- Nothing was run against a real hub: the device/hub wiring was type-checked only, and
  `docs-site/guide/sync.md`'s example was read, not executed (it is covered by `pnpm docs:examples`).
- What the hub does with a `Receive` answer shorter than its input (finding 8).
- Whether `Sync.hub` without `SyncRpcMiddleware.syncAuthentication()` fails at layer build or at the first RPC.
- The name counts in the header table are `grep -c '^export '` per file, so they include types and re-exports.
- `SyncRpcServer`, `Skew`, `WireChain` and `Rewrites.follow`'s body were skimmed, not read; `SyncServer.ts`
  (1,886 lines) was read only for its options, service and layers.
- `module-analysis.md` §3.12 was not re-read; `interface-redundancy.md` §7 was, and its rows on
  `RPC_PROTOCOL_HEADER`, the `StreamState` predicates and the `PushScheduler` vocabulary still stand.
