---
title: Sync
---

# Sync between devices and a hub

A device (a phone, a browser, a desk's laptop) keeps its own store, runs offline commands against it, and pushes
the chains it wrote to a **hub**, which admits them event by event and serves back what the device may receive.
`@causalog/sync` is that protocol and both of its ends: `@causalog/sync/hub` for the hub, `@causalog/sync/device`
for the device. Why two histories can always be merged, and which commands must therefore run on the hub, is on
[Synchronisation and coordination](/sync); this page is how the pieces are put together and what each rule is.

The protocol is specified in [the sync protocol specification](/reference/spec-sync-protocol), version 9. It runs
on Effect RPC (`SyncRpc.EventSyncRpcs`) over HTTP; the package ships the RPC group, its handlers and its
middlewares, and the host serves them with `effect/rpc`'s server and client, as it serves any other RPC group.

## A hub and a device

```ts example
import { Effect, Layer, Option, Schema as S } from "effect"
import { RpcTest } from "effect/rpc"
import { Authentication, Model, Registry } from "causalog"
import { Memory } from "causalog/memory"
import { Kv, streamStateBacking } from "@causalog/kv"
import { SyncAuthDenied, SyncRpc, SyncRpcMiddleware } from "@causalog/sync"
import { ReplicationStream, Sync } from "@causalog/sync/device"
import { Admission, BackupSafe, Quarantine, Receive, Sync as HubSync } from "@causalog/sync/hub"

const registry = Registry.define({
	Shipping: {
		PackageScanned: { payload: { hub: S.String }, oneFactPer: "occurrence", authoring: "device" },
	},
	// The rejection event a hub command appends for a quarantined event.
	Quarantine: Quarantine.events,
})

const origin = "courier-phone-17"

/** The hub: admission's functions, what a device may receive, and the backup-safe watermark. */
const hub = HubSync.layerHub({
	admit: Admission.make(registry, { standing: () => Effect.succeed(Admission.everything) }),
	receive: Receive.everything,
	backupSafe: BackupSafe.behind({ events: 10_000 }),
}).pipe(
	Layer.provideMerge(Memory.layer(registry)),
	// Every sync RPC is authenticated through the core's Authentication port.
	Layer.provideMerge(
		SyncRpcMiddleware.layerAuthentication().pipe(
			Layer.provide(Authentication.layer(Authentication.test({ "phone-token": { subject: origin } })))
		)
	)
)

/** What the phone pulls: the packages scanned at one hub, a selection built from the kit's filters. */
const { Filter } = Model.kit(registry)
const scansAt = ReplicationStream.make("scansAt", (p: { readonly hub: string }) =>
	Filter.tag("PackageScanned").where({ hub: p.hub })
)

/** The device's key-value backing: its events, and the state of what it pulls. */
const backing = Kv.Backing.memory()

/**
 * The device, in one call: its origin, its hub, what it pushes and pulls, and where it keeps the state of
 * what it pulls, over its store. The hub is in process here, for a test; a device in production reaches it
 * with `Sync.http("https://events.example.com/rpc", { bearer })` and a `FetchHttpClient.layer`.
 */
const deviceWith = (bearer: string) =>
	Sync.layerDevice(registry, {
		origin,
		hub: Sync.rpc(RpcTest.makeClient(SyncRpc.EventSyncRpcs), { bearer }),
		push: { selectors: [] },
		pull: [scansAt({ hub: "cairo" })],
		state: Sync.layerStateInBacking(streamStateBacking(backing)),
	}).pipe(Layer.provideMerge(Kv.layer(registry, { backing })))

/** Pushes what the device holds, then pulls its selections: whether both ran to their end. */
export const drainAll = (): Promise<boolean> =>
	Effect.runPromise(
		Sync.drain({ within: "25 seconds" }).pipe(Effect.provide(deviceWith("phone-token")), Effect.provide(hub))
	).then((report) => report.pushed.stoppedBy === "DONE" && report.pulled.stoppedBy === "DONE")

/** How many scans at "cairo" a drain pulled into the device. */
export const pullScans = (): Promise<number> =>
	Effect.runPromise(
		Sync.drain({ within: "25 seconds" }).pipe(Effect.provide(deviceWith("phone-token")), Effect.provide(hub))
	).then((report) => report.pulled.runs.reduce((n, run) => n + run.fetched, 0))

/** Whether the hub takes the device's token: a refused one is the device's to act on (sign in again), not an outage. */
export const signedIn = (bearer: string): Promise<boolean> =>
	Effect.runPromise(
		Sync.drain({ within: "25 seconds" }).pipe(
			Effect.as(true),
			Effect.catchIf(
				(error) => error instanceof SyncAuthDenied,
				() => Effect.succeed(false)
			),
			Effect.provide(deviceWith(bearer)),
			Effect.provide(hub)
		)
	)

/** Whether the device has reached its hub: the drain's health, its times as `Option<DateTime.Utc>`. */
export const reached = (): Promise<boolean> =>
	Effect.runPromise(
		Effect.andThen(Sync.drain({ within: "25 seconds" }), Sync.health).pipe(
			Effect.provide(deviceWith("phone-token")),
			Effect.provide(hub)
		)
	).then((health) => Option.isSome(health.lastContactAt) && Option.isNone(health.failingSince))
```

- **The hub** is `Sync.layerHub({ admit, receive, backupSafe, clockAhead? })` over any store layer: every store
  provides what a hub needs (its log, the device ledger, the alias table and the quarantine). `admit` is
  [admission](#admission), `receive` says which of the events about to be served a device may see (one boolean per
  event, in order; an event it may not see is answered as not found), and `backupSafe` is the
  [watermark](#the-backup-safe-watermark). `Sync.layerHubTrusted({ backupSafe, clockAhead? })` is a hub that judges
  no caller, for a hub whose devices are all trusted: it admits by structure and serves every event, and still
  says its watermark.
- **Authentication** is `SyncRpcMiddleware.layerAuthentication()` over the host's `Authentication` provider
  ([identity](./identity)): it provides the caller as the library's `Actor`, which admission and `receive` are
  given. A missing or refused credential is `SyncAuthDenied`; a provider that cannot be reached is
  `AuthenticationUnavailable`, which a device reads as no answer. The errors a hub answers with
  (`SyncAuthDenied`, `ProtocolTooOld`, `ProtocolTooNew`, `HubUnreachable`, …) and the ports a store implements for
  sync are `causalog/sync-ports`, which `@causalog/sync` re-exports: a device catches them by the class it imports
  from there.
- **The device** is `Sync.layerDevice(registry, { origin, hub, push, pull, state })`, a layer over the device's store
  (`Layer<Sync.Device, never, Store.Device>`), with the origin and the registry given once. `hub` is
  `Sync.http(url, { bearer })`, over the `HttpClient` in context, or `Sync.rpc(makeClient, { bearer })`, the
  Effect that makes an RPC client (`RpcTest.makeClient(SyncRpc.EventSyncRpcs)` in a test): the device sends its
  token and its protocol version itself, so the hub's layer carries neither. `push` takes the push selectors and
  `holdBack`, which keeps events younger than it back (they leave only through a selector). `pull` lists the
  selections, and `state` keeps their cursors and watermarks: `Sync.layerStateInMemory`, or
  `Sync.layerStateInBacking(streamStateBacking(backing))` beside the device's events (`streamStateBacking` is a root
  export of `@causalog/kv`), so a restart while offline still serves what converged before.
- **`Sync.drain({ within })`** opens a session (the handshake), pushes what is pending, then pulls each selection,
  and stops at its window. The push checks the window before each cycle, so it overruns it by at most one cycle
  (one submit, in as many calls as the hub's byte cap needs). A selection still running when the window closes is
  interrupted there, which may be in the middle of a call or of a page. Nothing is lost or duplicated: its cursor
  moves only after a page's events are stored, so the next drain resumes from there. The report says
  why each half stopped (`report.pushed.stoppedBy`, `report.pulled.stoppedBy`: `DONE`, `UNREACHABLE`,
  `STORAGE_FAILED`, `DEADLINE`, …). The drain fails only with what the device has to act on: `SyncAuthDenied`
  (sign in again), `ProtocolTooOld` or `ProtocolTooNew` (update), and `ReplicatedEventRejected` or
  `ReplicationUnsupported` (the hub served events that break their own ids, or that the device's store cannot
  hold). A hub that does not answer and a store that fails end the drain early, and `Sync.health` reports them: `lastContactAt` and `failingSince` are `Option<DateTime.Utc>`, and
  `failureKind` is `"UNREACHABLE"` or `"STORAGE_FAILED"`, the stop reasons' words for the same two conditions. The parts stay for a device that needs them apart:
  `HubClient.layerRpc(client, { origin })`, `PushWorker.drainPending`, and `PushWorker.layer(config)`, the
  same push as a background worker, which backs off while the hub is unreachable and handshakes again after each
  outage.
- **A selection** is what a device pulls: `ReplicationStream.make(name, (params) => filter)`, the filter built
  with the kit's `Filter` (a leaf, or an `or` of leaves). The wire carries each leaf's tag, its payload predicate
  and the ids it traces to by any path, so a filter with a role path (`tracesTo(id, { via })`), with `ids`, with
  an `and` or with an `occurredAt` window is refused when the selection is made (`SelectionNotCarried`, naming
  the part), never widened. The device pulls each selection's events and their ancestors (`Replicator`, which
  `Sync.layerDevice` builds over its `state`).

`@causalog/testing/sync` runs the same pieces inside `Verify.model`: `SyncReplicas.transport()` replaces
`Verify`'s in-memory merges with this hub and device, so rules under merge are checked through the real sync
path.

## Protocol versions

Every request but the handshake carries its protocol version in the `x-causalog-protocol` header, and the
handshake carries it in its body. A hub at version N answers devices at N and N−1, and refuses any other with
`ProtocolTooOld` (naming the oldest it accepts) or `ProtocolTooNew` (naming the newest). So **hubs deploy first**:
a new hub keeps serving the devices that have not updated yet, and a device updates only once its hub runs the
version it speaks. The current version is 10, and it is also the oldest accepted: version 10 changed the storage
errors before the first release, with no adapter for 9 (the one exception to the rule).

| Version | What it added |
|---|---|
| 4 | rewrite aliases (`FetchAliases`, the handshake's `aliasVersion`) |
| 5 | the backup-safe watermark (`hubInstance`, `backupSafe`) |
| 6 | authorship: authoring classes and actor backlinks checked at the hub |
| 7 | admission: per-event verdicts, quarantine, budgets |
| 8 | the time policy: `ClockAhead` and the verdict's flag |
| 9 | the hub's chain budgets in the handshake, which devices split their chains by |
| 10 | the storage errors: `StorageUnreachable` and `StorageBusy` (retry), a store's rejected statement as a defect with no detail |

The repository replays recorded traffic of each supported version in CI, so a change that would break an older
device fails before it ships.

## The handshake and registry fingerprints

A device opens with `Handshake`: its protocol version, its event id format, and its registry, as a
**fingerprint** (a hash of every tag with its revision, backlinks, deprecation and authoring class, independent of
the order they were defined in) with the revisions per tag. The hub answers with its own versions, its instance,
its clock, its alias version, its backup-safe watermark and (version 9) its chain budgets.

The hub keeps the presented registry as a claim, and records it for the device at the device's next acknowledged
push, only ever forward (a device cannot move its recorded build back). The recorded build is what the hub judges
**deprecated tags** by: an event of a tag deprecated in a build the device already runs is refused with its whole
chain, while a device whose recorded build predates the deprecation may still push it. The hub knows its own
build and the published ones it is given (`Admission.make(registry, { published: [Registry.describe(old)] })`);
a fingerprint of no known build is judged to know every deprecation. `Sync.recentRegistries` lists the builds the
devices seen in the last 30 days run, for a deploy gate that checks a new registry against them.

## Evolving the registry while devices lag

Devices update late, so a hub and its devices run different registries for a while. The rules
([`evolution.md`](https://github.com/hzmmohamed/causalog/blob/main/docs/architecture/evolution.md), decision DR-20):

- **The hub's registry is a superset of every device's.** A new tag or revision reaches the hub first.
- **A store keeps what it cannot decode.** An event of a tag the store's registry does not define, or recorded at a
  revision newer than it knows, is checked as far as the registry allows (its canonical form, its id, its
  parents), stored encoded, and served as it was received. Nothing is lost on a device that has not updated, and
  once it updates, the events decode. A read that meets one reports it to `onUndecodable` (with
  `UNKNOWN_TAG` or `NEWER_REVISION`) when the caller passes one, and otherwise fails with
  `StoredPayloadUndecodable`; a query of known tags never selects one.
- **A change must be compatible.** `Registry.incompatibilities(previous, next)` lists what a new registry breaks:
  removing a tag, lowering a revision, removing a backlink or one of its targets, or moving the revision a backlink
  is required from. Adding tags, revisions (a payload revision with its `upcast`), backlinks and targets, making a
  required backlink optional, and deprecating a tag are compatible.
- **A backlink can become required from now on.** `Registry.define({ … }).addBacklink(tag, { key: target },
  { requiredFrom: "now" })` bumps the tag's revision; every store then refuses an event recorded at that revision or later without the key
  (`BacklinkMissing`), and keeps accepting the older ones without it.

`SyncLaws.evolutionAcrossReplicas` (`@causalog/testing/sync`) checks a store against these rules through a real
hub and device on different revisions: both sides write, the device pushes and pulls, both end with every event
byte for byte, the old device reports only the events it cannot decode, and reopened on the new registry it
decodes all of them.

## History rewrites and aliases

A rewrite replaces a history with a new one whose events have new ids: to remove personal data from payloads, say
(decision DR-24). It is planned, checked and applied in steps, all in the `Rewrite` namespace of `causalog`:

1. `Rewrite.transform(name, { registry, tags, map })` says how each event of the named tags changes (its payload,
   its backlinks); `map` is given a salt derived from the event's old id with a key, so the same rewrite run twice
   gives the same ids.
2. `Rewrite.plan(original, transform)` computes the new history and the map from each old id to its new one, and
   `Rewrite.apply(plan, target)` writes it into an empty store.
3. `Rewrite.verify(original, rewritten, plan, { queries })` checks that every new event re-hashes to its id, that
   the ids are exactly the plan's, and that each query given (`Rewrite.check(query, params)`) answers the same on
   both, under the id map. It fails with `RewriteEventsMismatched` or `RewriteAnswerChanged`.
4. `Rewrite.swap(store, plan)` records the rewrite in the store's **alias table**, once per rewrite id; each new
   event keeps the sync state of the one it replaces.

After the swap, `getById(oldId)` answers the new event, marked `aliasOf: oldId`, so a link or a bookmark to an old
id keeps working. The hub serves its rewrites to devices (`FetchAliases`), and a device follows them before it
pushes or pulls (`Rewrites.follow` in `@causalog/sync/device`): with the transform, it rewrites its own events and
checks that its map agrees with the hub's; without it, it takes the hub's events.

## The backup-safe watermark

A device may delete synced events to save space, but only those every backup of the hub holds, or a restore from
backup would lose events that now exist nowhere. The hub declares a **backup-safe watermark**, a position at or
below its head that every backup holds, and sends it with every handshake and push:
`BackupSafe.behind({ events })` is the head minus that many positions (at least the database's point-in-time
recovery window), and `BackupSafe.atHead` is the head itself, for a hub with no backups to
restore, as in tests. `Sync.layerHub` requires one, so no production hub gets a silent default.

A device deletes only below the watermark: `Prunable.deleteEvents` refuses with `ABOVE_BACKUP_WATERMARK` above it.
The watermark never moves back while the hub stays the same instance. A restored hub is a new instance (its
handshake says so), and the device then offers every synced event above the last watermark again, so the restored
hub gets back what its backup missed. On a device, the memory, key-value and SQLite stores keep the watermark.

## The hub on a Durable Object

On Cloudflare, the hub is a Durable Object: `SyncHub.make(registry, options)` of `@causalog/do/sync` is
`Sync.layerHub(options)` on the object's unit store (`UnitStore.layer`), served over HTTP. Its `fetch(request)`
answers a request from `Sync.http` on the unit in context, its caller authenticated by the `Authentication` in
context, and it answers whatever path the object's class routes to it. The options are `Sync.layerHub`'s and judge
the same way, with `SyncRpcMiddleware.layerAuthentication`'s two: `credential` (a cookie or a service-key header to
read besides a bearer token) and `actor` (the caller's `Actor`, with its device or service principal and the
application's `app`, which `admit` and `receive` are given). The unit store is built once each time the object
wakes, and the hub once for each unit store, on its first request. What the hub knows of its devices is the unit's
(the device ledger and the quarantine are in its storage), so a device goes on syncing after the object was evicted.
An application without sync does not install `@causalog/sync`, because the hub is an entry of its own
(`@causalog/do` takes `@causalog/sync` as an optional peer).

```text
SyncHub.make(registry, { admit, receive, backupSafe, clockAhead?, credential?, actor? }): { fetch }
  fetch(request: Request): Effect<Response, never, Store.Hub | Authentication.Service>

in the object's class, once per wake:   ManagedRuntime.make(UnitStore.layer(registry, { storage: ctx.storage, epoch })
                                          + the Authentication layer)
in its fetch:                           runtime.runPromise(hub.fetch(request))
```

The [package's README](https://github.com/hzmmohamed/causalog/tree/main/packages/do#readme) has the whole class.

**`backupSafe` on Cloudflare.** Cloudflare can restore an object to any point of the last 30 days. A restore takes
away what was written after that point. So `backupSafe` needs a window of at least 30 days of the unit's writes:
`BackupSafe.behind({ events })` with `events` over the number of events the unit stores in 30 days. Never use
`BackupSafe.atHead` for a real hub, because it lets a device delete events that a restore would lose. After a
restore, the deploy raises the unit's `epoch`. The hub's instance is the unit's, so each device sees a new instance
at its next handshake and offers again every event above the last watermark.

## Time: claimed and recorded

Every event carries the time its writer claims (`occurredAt`), which is part of its id, and the hub records the
time it stored it, which is not. Commands read the time from Effect's `Clock` (`DateTime.now`), never from the
global `Date`, so a test controls it with `TestClock` and a device can correct it (decision DR-23):
`DeviceClock.ntp({ query, every, maxRoundTrip })` (in `causalog/store`) keeps the device's clock corrected by the
median offset of an NTP-like query the application supplies, and `DeviceClock.layer({ offset })` applies a fixed
one.

The hub never refuses an event for its time, since a refused event could never be sent again with a corrected
time without changing its id. An event claiming a time more than five minutes ahead of the hub's clock is
quarantined as `ClockAhead` instead (`clockAhead` on `Sync.layerHub` changes the window, `false` turns it off), with
every event of the push that backlinks it, and is released into the log once the hub's clock passes the claimed
time: at the start of each push, or by `Quarantine.releaseDue()` from a fiber of the host's. An admitted event
that claims a time before the device's last acknowledged sync carries the flag `"older than last sync"` in its
verdict, which the device records. `SyncLaws.skewedClocks` checks that devices whose clocks run ten minutes
ahead or a day behind lose nothing and fold to the same answers as devices with correct clocks.

## Admission

A pushed event is a fact that already happened, so the hub does not run its command again. It does judge, per
event, whether the device was allowed to author it, and answers each event with a **verdict**: `admitted`,
`quarantined` (with a reason) or `refused`. The checks run in order:

1. **Structure**: the event re-hashes to its id, its payload is canonical, its parents are held or earlier in the
   push, and its path agreements hold. A failure is refused.
2. **Authorship**: a tag that is not `authoring: "device"` is refused (`AuthoringClassRefused`), and so is an
   actor backlink that does not name the signed-in caller (`AuthorMismatched`) ([identity](./identity)).
3. **Write relation and standing**: a tag declared `authoring: { device: { relation, at } }` is admitted only when
   the named relation holds for the author at the event its backlink `at` points to, and every backlink must point
   inside what the author could read. Both are judged **as of the hub position the device last acknowledged**, so a
   revocation the device had not heard of does not refuse work recorded before it. A failure is quarantined.
4. **The application's own checks**, given to `Admission.make` as `checks`.
5. **Time**: `ClockAhead`, above.

The relations and the standing are the application's functions:
`Admission.make(registry, { relations, standing, checks?, published?, budgets? })`, each given the caller's
`Actor`. A device tag naming a relation that `relations` lacks stops the hub when it is composed, not at the first
event. The descendants of a refused event in the same push are refused, and those of a quarantined one are
quarantined. The device records each verdict and never offers a refused or quarantined event again.

**Quarantine is never a drop.** A quarantined event is stored on the hub apart from the log: no query, fold or
fetch sees it. `Quarantine.list()` lists them, oldest first, with their reasons; `Quarantine.accept(id)` admits one
into the log (once its quarantined parents are admitted), and `Quarantine.reject(id, reason)` appends a
`QuarantinedEventRejected` event naming it (the registry includes `Quarantine.events` for it). They are library
functions, not commands: the application wraps them in hub commands of its own, run by whoever may decide.

## Budgets and long offline histories

A push has budgets (decision DR-22), so one device cannot make the hub do unbounded work:

| Budget | Default |
|---|---|
| bytes per push | 8 MiB (a device sends at most 4 MiB) |
| events per chain | 2,000 |
| chain depth (the longest path of backlinks inside one chain) | 64 |
| events per push waiting on a parent that has not arrived | 10,000 |

A push over a budget fails whole with `BatchTooLarge`, naming the budget, its limit and the count, and nothing
of it is stored; the device halves the batch and sends it again. A device that was offline for a long time does
not send its history as one huge chain: it cuts each chain into consecutive chains within the budgets, each sent
after the one it continues, so the hub admits them in order. A hub changes the last three budgets with
`Admission.make(..., { budgets })`. From version 9 the handshake announces the per-chain ones and a device cuts its
chains by them; a version 8 device still cuts by the defaults, so a hub that lowers them refuses its long chains
until it updates.

## A chain is stored in one transaction

Every store takes in a chain that was written elsewhere with `insertReplicatedEvents`, in one transaction: the
first event that fails fails the call and nothing of the chain is stored, while events it already holds are
skipped. The hub stores each admitted chain this way, a chain longer than 500 events in slices of 500, each stored
whole or not at all. A chain's transaction holds one connection while the admission and receive functions read
around it, so a hub that serves one request at a time needs a Postgres pool of two connections, and one serving
`n` requests at once needs `n + 1` (the specification's §14).

Next: [offline answers](./offline), for what an app shows while its events wait for the hub.
