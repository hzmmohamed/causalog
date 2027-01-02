# @causalog/do

[causalog](../causalog#readme) on a Cloudflare Durable Object. It holds the unit store, one whole causalog store on
one object (`UnitStore.layer`, the one way to put a store on a Durable Object), the port, the part of a SQLite-backed
object's `ctx.storage` that causalog calls, with the object's limits, a `SqlClient` over that storage, and a Node
stand-in for the storage that tests run on.

```sh
npm install causalog @causalog/do @causalog/sqlite effect
```

Coding agents: read `node_modules/causalog/AGENTS.md` first (the rules of the API, a complete model, the
mistakes it prevents).

- `UnitStore.layer(registry, { storage, epoch?, onAppended? })` is the store of a Durable Object, from its
  `ctx.storage` and nothing else: the hub's services (`Store.Hub`: `EventStore`, `Sequenced`, `Prunable`, the alias
  table, `SyncInbox`, `SyncStatus`, the device ledger and the quarantine), over `DurableObjectSql.layer`. It fits the
  object's limits: an event whose row would be over 8 MB is refused by name (`StorageRejected`, with its tag and
  size) before anything is written; past 8 GB the unit logs a warning, once each time the object wakes; at 10 GB, the most one object stores,
  every write is refused with `StorageRejected` naming it, and reads still answer. One object is one writer, so a
  unit serves about 1,000 requests a second. `epoch` (default 1) is part of every position the unit issues: after a
  point-in-time restore of the object, the deploy raises it, so positions issued after the restore point, naming
  events the restore took away, are refused with `PositionFromAnotherInstance`. `onAppended` runs after each commit
  that stored something, with its last position and tags. `UnitStore.describe()` is the layout a deployment manifest
  records (`Deployment.manifest(model, { store: UnitStore.describe() })`); a unit a newer build wrote refuses to
  open with `StoreLayoutTooNew`, and is left as it was.
- `@causalog/do/sync` is the sync hub on a Durable Object: `SyncHub.make(registry, { admit, receive, backupSafe,
  clockAhead?, credential?, actor? })` is `Sync.layerHub` of `@causalog/sync/hub` on the unit store (with
  `SyncRpcMiddleware.layerAuthentication`'s `credential` and `actor`), and its `fetch(request)` answers the
  sync RPCs over HTTP, as a device's `Sync.http` sends them, on the unit and the `Authentication` in context. It keeps
  nothing between requests, so a device goes on syncing after the object hibernated. `@causalog/sync` is an optional
  peer: install it (`npm install @causalog/sync`) only for this entry. Cloudflare restores an object to any point of
  the last 30 days, so `backupSafe` is `BackupSafe.behind({ events })` with more than 30 days of the unit's writes
  ([Sync](https://github.com/hzmmohamed/causalog/blob/main/docs-site/guide/sync.md#the-hub-on-a-durable-object)).
- `Subscriptions.make(registry, { sockets, filter })` sends a unit's events to clients over hibernatable
  WebSockets, and `Subscriptions.connect(registry, { url, from?, fetch? })` is the client's stream of them. `filter`
  is the application's permission check, asked with the upgrade request: the events that connection may see, or a
  `Response` that refuses it; nothing a client sends changes it. What a socket needs is kept with it, so the object
  can be evicted while its sockets stay open. A backlog comes in pages the client asks for (200 events or 1 MiB),
  then each commit as it is stored; after a drop, the client connects again from the last position it has.
- `@causalog/do` loads no Node built-in, so a Worker bundles it. It exports the port's types
  (`DurableObjectStorage`, `SqlStorage`, `SqlStorageCursor`, `SqlStorageValue`, `DurableObjectTransaction`), which
  an object's `ctx.storage` already is, and `Limits`: 100 bound parameters and 100,000 bytes a statement, 8 MB a
  value or a row, 100 levels of expression, each with the page it comes from.
- `DurableObjectSql.layer({ storage })` is a `SqlClient` over the object's storage, built on
  `@effect/sql-sqlite-do`, on which the unit store runs.
  `sql.withTransaction` sends no transaction SQL: it is one synchronous commit, its effect run to its end inside one
  `storage.transactionSync()`, so no other task of the object runs between its first statement and its last, and a
  failure discards all its writes. Every write of the store (an append, a replicated chain, a delete, a rewrite's
  swap) commits this way, and subscribers hear it once the commit has returned. A transaction inside another is a
  nested `transactionSync`: when it fails it discards only its own writes. A commit cannot wait: a step inside it
  that is not synchronous (a promise, a sleep) stops it with a defect saying so, and nothing it wrote is kept. A wait
  inside an uninterruptible region, or in a fibre started with `Effect.forkDetach`, is not stopped but left behind:
  the commit ends without it, and a statement of the client after it fails because its transaction has ended. A
  statement the object refuses fails with a `SqlError`.
- `@causalog/do/testing` is Node only. `DurableObjectStorage.make()` gives that storage over `node:sqlite`, in
  memory or in a file (`make({ filename })`), and refuses what the object refuses: `BEGIN`, `COMMIT`, `ROLLBACK` and
  `SAVEPOINT` (a transaction is `transactionSync` or `transaction`), and a statement, a value or a row over a limit.
  It is storage only: no alarms, sockets or key-value API.

```ts example
import { DurableObjectStorage } from "@causalog/do/testing"

const storage = DurableObjectStorage.make()
storage.sql.exec("CREATE TABLE parcels (id TEXT PRIMARY KEY, weight REAL)")
storage.transactionSync(() => {
  storage.sql.exec("INSERT INTO parcels VALUES (?, ?)", "p1", 2.5)
})
export const weight = storage.sql.exec<{ weight: number }>("SELECT weight FROM parcels").one().weight
storage.close()
```

A unit's events over WebSockets: the object's side, whose filter is the application's permission check, and a
Worker's client of it:

```ts example
import { Effect, Schema as S, Stream } from "effect"
import { Subscriptions, UnitStore, type DurableObjectStorage } from "@causalog/do"
import { Model, Registry } from "causalog"

const parcels = Registry.define({
  Shipping: {
    ParcelRegistered: { payload: { ref: S.String }, oneFactPer: ["ref"] },
    ParcelDelivered: { payload: { ref: S.String }, oneFactPer: ["ref"] },
  },
})
const kit = Model.kit(parcels)

// The object's side, made each time the object wakes, before it serves a request. `sockets` is the object's
// (Alchemy's `ObjectState.sockets`); its fetch, webSocketMessage and webSocketClose go to the bridge.
export const bridgeOf = (storage: DurableObjectStorage, sockets: Subscriptions.Sockets) =>
  Subscriptions.make(parcels, {
    sockets,
    // The Worker checked the caller and named their desk in a header; the client cannot change it.
    filter: (request) =>
      Effect.succeed(
        request.headers.get("x-desk") === "delivery"
          ? kit.Filter.tag("ParcelDelivered")
          : new Response("sign in at the depot first", { status: 401 })
      ),
  }).pipe(Effect.provide(UnitStore.layer(parcels, { storage })))

// The client's side, in a Worker: the upgrade goes through the object's stub. In a browser, leave out `fetch`.
export const deliveries = (stub: { readonly fetch: (request: Request) => Promise<Response> }) =>
  Subscriptions.connect(parcels, { url: "https://depot/live", fetch: (request) => stub.fetch(request) }).pipe(
    Stream.runForEach(({ event }) => Effect.log(`delivered ${event.payload.ref}`))
  )
```

The unit store of a Durable Object, in its class (in a Worker, `extends DurableObject` of `cloudflare:workers`,
whose constructor takes `ctx` and `env`):

```ts example
import { Effect, ManagedRuntime, Schema as S } from "effect"
import { UnitStore, type DurableObjectStorage } from "@causalog/do"
import { EventStore, Model, Registry } from "causalog"
import type { Store } from "causalog/store"

const parcels = Registry.define({
  Shipping: { ParcelRegistered: { payload: { ref: S.String }, oneFactPer: ["ref"] } },
})
const kit = Model.kit(parcels)

export class ShippingUnit {
  // Built once per wake of the object. The deploy raises UNIT_EPOCH after a point-in-time restore.
  readonly runtime: ManagedRuntime.ManagedRuntime<Store.Hub, UnitStore.LayerError>

  constructor(ctx: { readonly storage: DurableObjectStorage }, env: { readonly UNIT_EPOCH?: string }) {
    this.runtime = ManagedRuntime.make(UnitStore.layer(parcels, { storage: ctx.storage, epoch: Number(env.UNIT_EPOCH ?? "1") }))
  }

  registered(): Promise<number> {
    return this.runtime.runPromise(Effect.flatMap(EventStore, (events) => events.count(kit.Filter.tag("ParcelRegistered"))))
  }
}
```

In a test, the storage is the shim's:

```ts example
import { Effect, Schema as S } from "effect"
import { UnitStore } from "@causalog/do"
import { DurableObjectStorage } from "@causalog/do/testing"
import { EventStore, Model, Registry } from "causalog"

const parcels = Registry.define({
  Shipping: { ParcelRegistered: { payload: { ref: S.String }, oneFactPer: ["ref"] } },
})

const storage = DurableObjectStorage.make()

export const registered = Effect.flatMap(EventStore, (events) =>
  events.count(Model.kit(parcels).Filter.tag("ParcelRegistered"))
).pipe(Effect.provide(UnitStore.layer(parcels, { storage })))
```

The sync hub of a Durable Object, in its class (`@causalog/do/sync`, with `@causalog/sync` installed):

```ts example
import { Effect, Layer, ManagedRuntime, Schema as S } from "effect"
import { Authentication, Registry } from "causalog"
import { UnitStore, type DurableObjectStorage } from "@causalog/do"
import { SyncHub } from "@causalog/do/sync"
import { Admission, BackupSafe, Quarantine, Receive } from "@causalog/sync/hub"

import type { Store } from "causalog/store"

const parcels = Registry.define({
  Shipping: { ParcelScanned: { payload: { ref: S.String }, oneFactPer: ["ref"], authoring: "device" } },
  Quarantine: Quarantine.events,
})

const hub = SyncHub.make(parcels, {
  admit: Admission.make(parcels, { standing: () => Effect.succeed(Admission.everything) }),
  receive: Receive.everything,
  // More than Cloudflare's 30 days of restore points at this unit's rate of writes.
  backupSafe: BackupSafe.behind({ events: 100_000 }),
})

export class ShippingHub {
  // Built once per wake of the object. The deploy raises UNIT_EPOCH after a point-in-time restore.
  readonly runtime: ManagedRuntime.ManagedRuntime<Store.Hub | Authentication.Service, UnitStore.LayerError>

  constructor(ctx: { readonly storage: DurableObjectStorage }, env: { readonly UNIT_EPOCH?: string }) {
    this.runtime = ManagedRuntime.make(
      Layer.merge(
        UnitStore.layer(parcels, { storage: ctx.storage, epoch: Number(env.UNIT_EPOCH ?? "1") }),
        // A stand-in for the application's provider (`@causalog/auth-oidc`, or its own).
        Authentication.layer(Authentication.test({ "scanner-token": { subject: "scanner-1" } }))
      )
    )
  }

  // Every request the Worker routes here is a sync RPC, as a device's Sync.http sends it.
  fetch(request: Request): Promise<Response> {
    return this.runtime.runPromise(hub.fetch(request))
  }
}
```

The entries' API is in `api/causalog-do.api.md`. Peer dependencies: `effect`, `causalog` and `@causalog/sqlite`, whose SQLite store the unit store runs, and, for `@causalog/do/sync` only, `@causalog/sync` (optional).

MIT — see [LICENSE](./LICENSE).
