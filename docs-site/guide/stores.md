---
title: Stores
---

# Stores

A model runs on any store: the same registry, commands and queries, and the same answers, whichever store holds
the events. Each store is a layer built from the registry, and every one of them implements the same contract and
passes the same laws (`@causalog/testing/laws`), so a program written against the memory store in the guide runs
unchanged on the others.

| Store | Package | Where it runs | Built with |
|---|---|---|---|
| Memory | `causalog/memory` | tests, a browser tab, a demo | `Memory.layer(registry, options?)` |
| SQLite | `@causalog/sqlite` | a Node process, a Cloudflare Durable Object | `Sqlite.layer(registry, options?)`, given a `SqlClient` |
| Postgres | `@causalog/postgres` | a server or a Worker over Neon (the hub) | `Postgres.layer(registry, options?)`, given a `PgClient` ([Deploying](./deploying)) |
| Key-value | `@causalog/kv` | a phone, a browser, anything with a synchronous key-value storage | `Kv.layer(registry, { store })` |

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
parameters one statement binds; inserts and id lookups are split to stay under it, and a Cloudflare Durable
Object needs 100. Payload conditions (`.where`) compile to SQL with every field path and literal bound as a
parameter, never spliced into the query text.

## Key-value

The key-value store runs over any synchronous storage that can list keys by prefix and tell its listeners which
key changed (`ListenableKeyValueStore`). The package ships a memory backing and no driver: an application adapts
its own storage (a phone's key-value store, say) to the port, which has six members.

```ts example
import { Schema as S } from "effect"
import { Registry } from "causalog"
import { Kv, ListenableKeyValueStore } from "@causalog/kv"

const registry = Registry.define({
	Shipping: {
		PackageScanned: { payload: { hub: S.String }, oneFactPer: ["hub"] },
	},
})

/** The port an application implements over its own storage; `memory()` is the one the package ships. */
const backing: ListenableKeyValueStore = ListenableKeyValueStore.memory()

export const Store = Kv.layer(registry, { store: backing, prefix: "shipping:" })
```

- **`get`, `set`, `delete`, `keys(prefix)` and `listen(listener)`** are required. Each may throw; the store reports
  a throw as `PersistedStorageError`. `listen` must report writes made by any handle over the same storage, so two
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
