---
title: "Store authors"
---

# Store authors

Every store passes the same laws: appending a history twice changes nothing, every arrival order stores the same
events, an event whose parent is missing is refused, reads and subscriptions agree with the memory store, two
replicas exchanging events converge, and a subscription resumed from any position has no gap and no repeat.
`Verify.stores` (from `@causalog/testing`) runs those laws on a store, over generated histories of a model's
registry. This page is for checking a store you wrote, or the stores your application runs on.

## `layerTest`: a new, empty store per build

The laws build the store many times, once per history and per order, and each build must start empty. So
`Verify.stores` does not take a store's layer: it takes a function from a registry to a layer that builds a
fresh store every time it is built. Each store package exports one, named `layerTest`:

| Store | `layerTest` | What it needs |
|---|---|---|
| Memory (`causalog/memory`) | `Memory.layerTest` | nothing |
| SQLite (`@causalog/sqlite`) | `Sqlite.layerTest` | nothing: an in-memory database per build |
| Key-value (`@causalog/kv`) | `Kv.layerTest` | nothing: a fresh memory backing per build |
| Postgres (`@causalog/postgres`) | `Postgres.layerTest({ tableName })` | a `PgClient`; it deletes every row of `tableName` on each build, so give it a table of its own |

A store of your own needs the same shape. Here, a SQLite store on its own table, on an in-memory database per
build; `storeName` is optional and names the store in the report:

```ts example
import { SqliteClient } from "@effect/sql-sqlite-node"
import { Layer } from "effect"
import { Sqlite } from "@causalog/sqlite"
import type { SealedEventRegistry } from "causalog/store"

/** What `Verify.stores` takes, like `Sqlite.layerTest`: a new, empty store every time the layer is built. */
export const layerTest = Object.assign(
	(registry: SealedEventRegistry) =>
		Layer.suspend(() =>
			Sqlite.layer(registry, { tableName: "shipping_events" }).pipe(
				Layer.provide(SqliteClient.layer({ filename: ":memory:" }))
			)
		),
	{ storeName: "shipping (SQLite)" }
)
```

`Layer.suspend` makes the layer anew on each build, so nothing is shared between two builds. A store over a real
database instead clears its table when it is built, as `Postgres.layerTest` does.

## Running the laws

`Verify.stores(model, [layerTest, …], options)` runs every law on each store, over histories generated from the
model's registry, and fails with `ModelUnverified` naming the law that broke (`store law order violated`) and the
history it broke on:

<<< @/../examples/getting-started/test/verify.test.ts#stores

`options` takes the `budget` and the `seed`, as every check does (see [Verify](./verify#budgets-and-the-seed)),
and the number of histories and their size at its top level: `{ histories: 4, maxEvents: 6 }`. A store that needs
something from outside (Postgres needs a `PgClient`) passes that need on: provide it to the check, `Verify.stores` or `Verify.model` alike.

`Verify.model` runs the same laws as one of its four parts, on the stores of its `stores` option (the memory store
by default): `stores: [Memory.layerTest, Sqlite.layerTest]` checks the model's rules and the store laws on both.

## The store author's kit

A store's own code imports from two entries of the core. `causalog/store` is what a user of a store needs too:
the reader and writer services, positions, filters as data, `DraftEventChain`, `Export` and `Import`, and the
store errors. `causalog/store/authoring` is what only a store or sync author calls:

| Group | Names |
|---|---|
| implementing a store | `projectLayer`, `readerOf`, `writerOf`, `EventStoreShape`, `ReadContext`, `RangeRead`, `ReducerSql`, `AliasTable` |
| appending, as a store checks it | `ensureEmittable`, `isInputSlot`, `isNodeRef` |
| the reference matcher every store matches | `filterMatcher`, `matchesPayload`, `windowContains` |
| hashing and ids on the wire | `hashEvent`, `hashCanonical`, `canonicalStringify`, `EventIdSchema`, `EventTagSchema` |
| the registry's shape, as a store reads it | `backlinkTargets`, `isOptionalBacklink`, `isRequiredFromNow`, `isUnionBacklink`, `backlinkMigrationsOf` |
| pending chains, local-only tags | `selectPendingChains`, `takeWithinBudget`, `chainBounds`, `resolveLocalOnlyTags` |
| the ancestor walk | `withAncestors`, `AncestorNode` |

The [API report](https://github.com/hzmmohamed/causalog/blob/main/api/causalog.api.md) lists every name of both.

## What is not checked here

- **Registry evolution** needs two revisions of a registry, so `Verify.stores` leaves it out (*Left out* in the
  report); `StoreLaws.evolution` in `@causalog/testing/internal` runs it.
- **The conformance suite** (`runConformance` in `@causalog/testing/store`) is the store's behaviour case by
  case, as vitest tests: capabilities, views, reopening. The laws are properties over generated histories; a store
  author runs both.
