---
title: Stores
---

# Stores

A model runs on any store: the same registry, commands and queries, and the same answers, whichever store holds
the events. Each store is a layer built from the registry, and every one of them implements the same contract and
passes the same conformance suite (`@causalog/testing/store`), so a program written against the memory store in the guide runs
unchanged on the others.

| Store | Package | Where it runs | Built with |
|---|---|---|---|
| Memory | `causalog/memory` | tests, a browser tab, a demo | `Memory.layer(registry, options?)` |
| SQLite | `@causalog/sqlite` | a Node process | `Sqlite.layer(registry, options?)`, given a `SqlClient` |
| Unit | `@causalog/do` | a Cloudflare Durable Object | `UnitStore.layer(registry, { storage })`, given the object's `ctx.storage` |
| Postgres | `@causalog/postgres` | a server or a Worker over Neon (the hub) | `Postgres.layer(registry, options?)`, given a `PgClient` ([Deploying](./deploying)) |
| Key-value | `@causalog/kv` | a phone, a browser, anything with a synchronous key-value storage | `Kv.layer(registry, { backing })` |

Every layer provides the same services from one instance: the `EventStore` (and its reader and writer views),
`Sequenced` (positions, so that queries can wait for a command's writes), `Prunable` (deleting events it holds, below what sync allows), and
the ports that [sync](./sync) needs on a device and on a hub. A persistent store opened over a layout newer than its code
refuses to open with `StoreLayoutTooNew`, which names both versions, instead of reading what it does not
understand.

## SQLite

```ts example
import { SqliteClient } from "@effect/sql-sqlite-node"
import { Layer, Schema as S } from "effect"
import { Registry } from "causalog"
import { Sqlite } from "@causalog/sqlite"

const registry = Registry.define({
	Shipping: {
		PackageScanned: { payload: { hub: S.String }, oneFactPer: ["hub"] },
	},
})

export const Store = Sqlite.layer(registry, { tableName: "shipping_events" }).pipe(
	Layer.provide(SqliteClient.layer({ filename: "shipping.db" }))
)
```

`tableName` names the store's table (its side tables are named after it). `maxBoundParameters` is the most
parameters one statement binds. Inserts and id lookups are split to stay under it, and a read, count, subscription,
reducer or conflict check whose filter would bind more binds its values as one JSON array instead, so a filter of
hundreds of tags or ids still runs. Payload conditions (`.where`) compile to SQL with every field path and literal bound as a
parameter, never spliced into the query text.

## A Cloudflare Durable Object

On a Durable Object the store is the unit store of `@causalog/do`: `UnitStore.layer(registry, { storage })` builds
one whole store on one object from its `ctx.storage`, and needs nothing else. It is the one way to put a store on a
Durable Object. It is the SQLite store over the object's SQL storage, each write one synchronous commit, and
provides what a hub's store provides (`Store.Hub`); a unit has no hub of its own to push to, so it has no
`SyncQueue`. The object's class builds the layer once per wake, for example in a `ManagedRuntime` made in its
constructor, and runs each request on it. The [package's README](https://github.com/hzmmohamed/causalog/tree/main/packages/do#readme)
has the class in full.

- **The epoch after a restore.** `epoch` (default 1) is part of every position the unit issues. A point-in-time
  restore takes the object back to an earlier state, and the object cannot tell: positions issued after the
  restore point name events that are gone. So after a restore the deploy raises the epoch (from an environment
  variable, say): the restored unit then refuses every earlier position with `PositionFromAnotherInstance`, and a
  reader starts again from the beginning. Opened under the same epoch, the restored unit would accept them.
- **The limits.** A row holds at most 8 MB: an event whose row would be larger is refused with `StorageRejected`,
  naming its tag and size, before anything of the write is stored. Keep a large payload elsewhere and its reference
  in the event. One object stores at most 10 GB: past 8 GB the unit logs a warning, once each time the object wakes; at
  10 GB the object refuses every write, with `StorageRejected` naming the limit, and reads still answer. A statement
  binds at most 100 parameters, which the store fits.
- **About 1,000 requests a second.** One object runs one request at a time, so one unit serves about a thousand
  requests a second. Its cache holds 1,000 events, as an object has 128 MB of memory.
- **`onAppended`** runs after each commit that stored something, with its last position and the tags it stored.
- **`UnitStore.describe()`** is the unit's layout without an object, for a deployment manifest
  (`Deployment.manifest(model, { store: UnitStore.describe() })`). A unit a newer build wrote refuses to open with
  `StoreLayoutTooNew` and is left as it was; an older one is brought to this build's layout with its events.

### Its events over WebSockets

A unit sends its events to clients over hibernatable WebSockets: `Subscriptions.make` is the object's side,
`Subscriptions.connect` the client's. Cloudflare can evict the object while its sockets stay open, so a listener
costs nothing while nothing happens. What each socket needs (its filter and how far it has been sent) is kept with
the socket, and the bridge made when the object wakes goes on serving it.

**The filter is the application's permission check.** `filter` is asked once, with the upgrade request: read who
the caller is from it (a header the Worker set once it checked them, a cookie) and answer the events that
connection may see, or a `Response` that refuses it (401, 403). A client's messages only ask for the next page of
its backlog: nothing a client sends widens or changes its filter. The filter is asked again only when the client
connects again, so a user who loses access keeps the socket they have until it closes.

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

- **Pages, then each commit.** A client with events behind it asks for them in pages of at most 200 events or 1 MiB
  (an event larger than that goes alone), so a long backlog never waits in the object's memory. Once it has caught
  up, each commit is sent to every socket whose filter it matches, one message a commit; a socket whose send fails
  is closed and the others get theirs. The append never waits for the sockets, and with none open it runs no
  statement more.
- **Going on after a drop.** A message on its way when a connection drops is lost, so only the client knows what it
  has. The stream ends with `SocketClosed`; connect again with `from` the position of the last event delivered, and
  each event arrives once. A position another unit issued is refused with `PositionFromAnotherInstance`.
- **The limits.** The filter is kept with its socket, which holds 16,384 bytes: a larger one is refused at the
  upgrade (413, `SocketRefused` naming its size).
- **Shared query answers** over a socket are not here: a socket carries events, and the client folds them into what
  it shows.

## Key-value

The key-value store runs over any synchronous storage that can list keys by prefix and tell its listeners which
key changed (`Kv.Backing`). The package ships a memory backing (`Kv.Backing.memory()`) and no driver: an application adapts
its own storage (a phone's key-value store, say) to the port, which has six members.

```ts example
import { Schema as S } from "effect"
import { Registry } from "causalog"
import { Kv } from "@causalog/kv"

const registry = Registry.define({
	Shipping: {
		PackageScanned: { payload: { hub: S.String }, oneFactPer: ["hub"] },
	},
})

/** The port an application implements over its own storage; `memory()` is the one the package ships. */
const backing: Kv.Backing = Kv.Backing.memory()

export const Store = Kv.layer(registry, { backing, prefix: "shipping:" })
```

- **`get`, `set`, `delete`, `keys(prefix)` and `listen(listener)`** are required. Each may throw. To say the storage
  cannot be reached, or is busy and the call is worth retrying, throw `StorageUnreachable` or `StorageBusy` (from
  `causalog`); the store reports any other throw as `StorageRejected`, with what was thrown as its cause. `listen` must report writes made by any handle over the same storage, so two
  stores opened over one backing see each other's events.
- **`setMany(entries)`** is optional and writes all of its entries or none. With it, a chain of events is written
  in one call, so a failed write leaves nothing; without it, the events are written parents first, so a failure
  midway leaves a valid prefix of the chain (every written event's parents are written) and the append fails.
- **`prefix`** (default `"causalog:"`) starts every key the store writes, so one backing can hold several stores,
  or other data beside one.
- **`onMetric`** is called once per measured store call, for an application that wants to time its storage.

A new version of the key-value store's layout migrates the backing in place when the store opens, with events
still waiting to be synced: nothing is sent or drained first, and no event's id changes. Each step writes its new
keys beside the old ones, then switches the layout with one write, then removes the old keys, and records each
phase as it finishes, so a crash at any point leaves a store that opens and finishes the step.

## Export and import

Every store exports its log in one format and imports it back, so the same file set is a backup, a way from one
store to another, and a way off a store altogether. `Export.run(store, { to })` writes the events in position
order as NDJSON segments; `Import.run(store, { from })` replays them through the store's replicated insert, which
re-hashes every event, so a damaged or edited line is refused rather than restored. Both take a store layer's
built context, and both live in `causalog/store`.

```ts example
import { Effect, Layer, Schema as S } from "effect"
import type { FileSystem, Path } from "effect"
import { Registry } from "causalog"
import { Memory } from "causalog/memory"
import { Export, Import } from "causalog/store"
import { Sqlite } from "@causalog/sqlite"
import { SqliteClient } from "@effect/sql-sqlite-node"

const registry = Registry.define({
	Shipping: {
		PackageScanned: { payload: { hub: S.String }, oneFactPer: ["hub"] },
	},
})

/** Moves every event of a memory store into SQLite: the same ids, in the same order. */
export const moveToSqlite: Effect.Effect<number, unknown> = Effect.scoped(
	Effect.gen(function* () {
		const from = yield* Layer.build(Memory.layer(registry))
		const to = yield* Layer.build(
			Sqlite.layer(registry).pipe(Layer.provide(SqliteClient.layer({ filename: "shipping.db" })))
		)
		const backup = Export.toMemory()
		const exported = yield* Export.run(from, { to: backup.to })
		yield* Import.run(to, { from: Import.fromMemory(backup.segments) })
		return exported.events
	})
)

/** A backup in a directory (Effect's `FileSystem`), and the restore from it into a fresh store. */
export const backUp: Effect.Effect<Import.Imported, unknown, FileSystem.FileSystem | Path.Path> = Effect.scoped(
	Effect.gen(function* () {
		const store = yield* Layer.build(Memory.layer(registry))
		yield* Export.run(store, { to: yield* Export.toDirectory("backups/2026-12-20") })
		const restored = yield* Layer.build(Memory.layer(registry))
		return yield* Import.run(restored, { from: yield* Import.fromDirectory("backups/2026-12-20") })
	})
)
```

- **Segments.** A segment holds at most `segmentSize` events (10,000 by default) and is keyed by the positions
  of its first and last events, `1-10000.ndjson`. Each line is one event as stored (its id, tag, payload,
  `occurredAt`, `persistedAt`, backlinks and payload revision, and, for an event authored there, its sync state).
  The last line is a footer with the segment's count, the SHA-256 digest of its ids, where the segment before it
  ended, and `last` on the export's last segment. The format is written down in
  `docs/architecture/operations.md` §1.
- **What an import checks.** Before it stores anything, the import checks the whole export: every segment's
  key, footer and lines (each against its id), and the chain of footers, so a lost segment, at the start, between
  two or at the end, is refused. A failure is `SegmentRefused`, naming the segment and the line or the missing
  positions. The store's own insert then checks every event again; if it refuses one (a parent it does not
  hold), the batches before it stay stored. Events the store holds already are skipped, so a repeated import
  goes on where it stopped.
- **Sync state is kept.** An event authored on the exporting store keeps where it stood with the hub. A
  pending one is still uploaded. An uploaded one is still kept from deletion until the hub's backup-safe
  watermark covers it, and is offered again after a hub restore. A refused or quarantined one keeps its verdict
  and reason. So a device can move its store by export and import.
- **A restore is a new store.** The imported store has its own instance id, so positions and commit tokens from
  before the restore are refused (`PositionFromAnotherInstance`), and devices that reconnect offer again what they
  hold above the hub's backup-safe watermark ([sync](./sync)).
- **Tags the registry does not know.** No read delivers them, so the export cannot carry them: every store
  refuses the export while it holds any (`UnknownTagsHeld`). Export with a registry that declares them.
- **An empty directory.** `Export.toDirectory` refuses a directory that already holds files
  (`DestinationNotEmpty`): give each export a directory of its own.

## Retention options

Every store takes two options about which events it keeps and sends (`RetentionOptions` of `causalog/store`):

| Option | Meaning |
|---|---|
| `localOnlyTags` | Tags whose events stay on this store: kept, read by its queries, never pushed to a hub. No tag may backlink one, since its children could not be sent without it. |
| `negatingTags` | Tags whose events negate another one (a revocation, a return, a resolution). Deleting a synced event refuses to delete one of them (`NEGATES_HELD`) while an event it backlinks is still held, since deleting the revocation alone would make its grant look live again. |

Both are checked against the registry when the layer is built, and a tag the registry does not define stops the
program at once: a misspelt tag would otherwise push the events it was meant to keep, or let a revocation be
deleted while its grant stays.

Next: [sync between devices and a hub](./sync).
