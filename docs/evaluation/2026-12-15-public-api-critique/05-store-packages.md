# Store packages: `@causalog/postgres`, `@causalog/sqlite`, `@causalog/kv`, `json-logic-effect`

Read at `bfffa9d5`. Entry points and export counts (from `api/*.api.md`):

| Package | Entry | Exports | Namespaces |
|---|---|---|---|
| `@causalog/postgres` | `.` | 11 | `Postgres` (`layer`, `readerLayer`, `writerLayer`) + 10 loose names |
| `@causalog/sqlite` | `.` | 2 | `Sqlite` (`layer`) + `SqliteStoreOptions` |
| `@causalog/kv` | `.` | 10 | `Kv` (`layer`) + 9 loose names |
| `json-logic-effect` | `.` | 16 | none: 7 functions, 1 class, 1 const, 7 types |

The store contract (`causalog/store`) and `Memory` are in the core file; they appear here only where a package's
shape follows from them.

## What reads well

- **One verb for every store.** `Memory.layer(registry)`, `Sqlite.layer(registry, options?)`,
  `Postgres.layer(registry, options?)`, `Kv.layer(registry, { store })` (DR-70). The guide's table
  (`docs-site/guide/stores.md:13-18`) is the whole mental model, and it is true.
- **The SQL client is a requirement, not an option.** `Postgres.layer` needs `PgClient`, `Sqlite.layer` needs
  `SqlClient`; the application builds the client the way `@effect/sql` documents. Nothing is wrapped. Running
  without one fails where an Effect user expects, in `R`: `Type 'PgClient' is not assignable to type 'never'`.
- **A misspelt option is caught with a suggestion**: `'tablename' does not exist in type 'PostgresStoreOptions'.
  Did you mean to write 'tableName'?` (checked with tsgo).
- **`applyStoreSchema` is idempotent and says what it did** (`{ from, layout, applied: [{ id, name }] }`), and
  refuses a newer layout before writing, with both versions in `StoreLayoutTooNew`.
- **`ListenableKeyValueStore` is small and honest**: six members, each documented with what happens when it
  throws and what `setMany`'s absence costs (`packages/kv/src/ListenableKeyValueStore.ts:19-39`).
- **Option JSDoc is thorough.** Every `PostgresStoreOptions` field says its default and why it exists.
- **`json-logic-effect`'s README states the semantics in one paragraph** (missing field is `null`, no coercion,
  code-point order), and `validateJsonLogic`'s message lists the supported operators.

## What does not

### 1. The layer's type names services the reader cannot look up (PG-1)

A deliberate type error shows what each layer provides:

```text
Postgres.layer(registry, { tableName })
  Layer<DeviceLedger | QuarantineStore | SyncInbox | SyncStatus | SequencedPrunableServices, LayerError, PgClient>
Postgres.layer(registry, { tableName, trackPending: true })
  Layer<SyncedStoreServices, LayerError, PgClient>
Sqlite.layer(registry)   Layer<DeviceStoreServices, SqlError | StoreLayoutTooNew, SqlClient>
Memory.layer(registry)   Layer<DeviceStoreServices, never, never>
```

`SequencedPrunableServices`, `SyncedStoreServices` and `DeviceStoreServices` are aliases exported only by
`causalog/internal` (`packages/causalog/src/StoreCapabilities.ts:204-222`), and `LayerError` is a file-private
alias (`packages/postgres/src/Layers.ts:33`). A hover or an error therefore answers "what does this layer give
me?" with three names that have no public home. An agent that wants to type a function over "any causalog store"
has to import from an entry whose header says "Not public API: no semver promise covers this entry"
(`packages/causalog/src/internal/index.ts:6`). `Sqlite.layer` and `Postgres.writerLayer` have no return
annotation at all (`packages/sqlite/src/Layers.ts:17-20`, `packages/postgres/src/Layers.ts:95-104`).

The same aliases also over-promise. `DeviceStoreServices` includes `SyncWatermark`, but `storeLayer` adds it only
when the instance has one (`StoreCapabilities.ts:254-255`), and `ReducerSql` is added "Not in `S`"
(`:262-264`): the type says a service is there when it may not be, and omits one that is. `Queries.run` finds
`ReducerSql` with `serviceOption`; nothing in a signature tells the reader that Postgres answers reducers in SQL
and memory does not (the test has to ask: `examples/company/test/stores.test.ts:67`).

### 2. A boolean option changes which services the layer provides (PG-2)

`trackPending: true` adds `SyncQueue` through an overload (`packages/postgres/src/Layers.ts:40-49`). The name
says nothing about sync or a queue; the effect is visible only as a different alias in the layer's type. A
developer who wires a Postgres device and forgets it gets `Service not found: SyncQueue` far from the option.
Postgres is also the only store with the switch: `Sqlite.layer`, `Kv.layer` and `Memory.layer` always provide
every port, so "which ports do I get" has two answers by package.

### 3. Three booleans whose defaults depend on each other (PG-3)

`live`, `migrate` and `backfillBacklinkMigrations` (`packages/postgres/src/Options.ts:28-88`): `migrate` and
`backfill…` default to `true`, unless `live: false`, in which case they "run only when asked for explicitly".
The guide's server uses `live: false, migrate: false` (`docs-site/guide/deploying.md:42`), the store test
builds a layer once only to migrate, `Layer.build(Postgres.layer(company, { tableName, live: false,
migrate: true }))`, then builds it again without (`examples/company/test/stores.test.ts:95-97`), although
`applyStoreSchema` exists for exactly that. Read aloud, `live: false` does not say "serverless", and
`migrate: false` does not say "wait for another service to migrate" (which is what it does when `live` is
true: `EventStoreSchemaPendingError`). The combinations are roles; the API offers flags.

### 4. Four words for the store's structure, and three loose functions beside a namespace (PG-4)

`postgresStoreSchema(options)` (data, no database), `readStoreSchema(options)`, `applyStoreSchema(options)`
(`packages/postgres/src/index.ts:3,8`) sit at the package root while `Postgres` is the namespace everything
else hangs off. The same thing is called *schema* here, *layout* in `StoreLayoutTooNew` and
`POSTGRES_LAYOUT_VERSION`, *migration* in the `migrate` option and `Migrate.ts`, and *DDL* in `ddlHash`. In an
Effect codebase "Schema" already means `effect/Schema`, and causalog's own vocabulary uses it for payloads; a
reader meeting `PostgresStoreSchema` beside `S.Struct` has to stop. `EventStoreSchemaPendingError` uses the
fourth spelling for the error a non-owner service waits on.

Nothing ties the schema step to the layer. The guide repeats the table name by hand
(`examples/getting-started/src/migrate.ts:12`, `applyStoreSchema({ tableName })`, and again in the server's
`Postgres.layer(registry, { tableName, … })`); `trackPending` and `payloadIndexes` must also match on both, or
the DDL hash differs and a `migrate: false` service waits for a migration that never comes. SQLite and KV
migrate inside the layer and have no such step, so the deploy story differs by store without the names saying
so.

### 5. Two leftovers at the Postgres root (PG-5)

- `liveNodesCreatedTotal` (`packages/postgres/src/Decode.ts:74`): a metric counter with no JSDoc, named for
  `LiveEventNode`, a type the library no longer has. It is the only metric any store package exports by value,
  so it reads as *the* metric of the store. The spans and metrics of the changeset (`causalog_appends_total`,
  …) are not exported; this one is.
- `describeSqlError` (`packages/postgres/src/SqlErrors.ts:26`): a general "print a `SqlError` usefully"
  helper. Useful, but it documents a deficiency (`PersistedStorageError.message` is the only place the SQLSTATE
  ends up) rather than an API a model author needs.

### 6. `onAppended(lastSequenceNumber: number)` leaks a sequence number (PG-6)

`packages/postgres/src/Options.ts:97`. Positions are opaque by contract rule 2; this hook hands the host a raw
number, and the JSDoc's use case (wake a projector drain) invites comparing it with `Sequenced.head`. It is
the one place a model author meets a sequence number without importing `causalog/store`.

### 7. `Kv.layer(registry, { store })`: the option is named after the thing being built (KV-1)

`packages/kv/src/Options.ts:8`. "The store's store" is how the call reads; the guide has to rename it to
*backing* in prose and in the variable (`docs-site/guide/stores.md:66-68`, `const backing: … =
ListenableKeyValueStore.memory()`), and the package's own adapter is called `streamStateBacking`. The type name
`ListenableKeyValueStore` is one word from Effect's own `KeyValueStore` service, but is a synchronous plain
object, not a service: an agent that knows Effect will try to `Layer.provide` it.

### 8. Two key-value ports and an adapter between them (KV-2)

The event store runs on `ListenableKeyValueStore` (`get`, `set`, `delete`, `keys(prefix)`, `listen`); the
replicator's state runs on `StreamStateKV` (`getString`, `set`, `remove`, `getAllKeys`), declared in
`causalog/internal` (`packages/causalog/src/SyncPorts.ts:1104`). `streamStateBacking(store)` converts one to
the other (`packages/kv/src/StreamStateBacking.ts:17`). Same concept, different verbs for each member, and the
second port's type is not importable from a public entry. The guide also names the adapter wrongly:
"`Kv.streamStateBacking`" (`docs-site/guide/sync.md:90`); the export is the root `streamStateBacking`, and
`Kv` holds only `layer`. An agent following the guide gets `Property 'streamStateBacking' does not exist`.

### 9. Two observability idioms (KV-3)

KV reports through a callback option, `onMetric: (metric: KvStoreMetric) => void`, with op names in
`SCREAMING_CASE` and a `Context.Reference` label (`StoreCallLabel`, `withStoreCallLabel`) exported at the
root; Postgres uses Effect `Metric` and spans. Four of the ten KV exports are metric plumbing. A host wiring
telemetry for a hub and a phone learns two systems.

### 10. `json-logic-effect`: an Effect package whose error is not an Effect error (JL-1, JL-2, JL-3)

- `JsonLogicError extends Error` with a hand-written `_tag` (`packages/json-logic-effect/src/errors.ts:12`), so
  it works with `catchTag` by accident of shape, is not `Schema`-encodable, and is thrown by
  `matchesJsonLogic`, `validateJsonLogic` and both SQL compilers. Only `evaluateJsonLogic` returns an `Effect`.
  The package name promises Effect; five of six entry functions throw.
- Every function repeats the package name instead of living in a namespace: `jsonLogicToPostgresWhere`,
  `jsonLogicToSqliteWhere`, `evaluateJsonLogic`, `matchesJsonLogic`, `validateJsonLogic`. The causalog packages
  all export one namespace; this one exports none.
- The two compilers take a positional `columnName` with different defaults: `"data"` for Postgres
  (`jsonlogic-to-sql.ts:828`), `"payload"` for SQLite (`:856`). Both stores keep payloads in `payload`; a
  caller who omits the argument gets a working SQLite query and a Postgres one against a column that is not
  there. `FieldTypeMap` is a mutable `Map` in a public signature.

## Proposed shape

**PG-1, PG-2: name what a layer provides, publicly, and make the queue a layer, not a flag.**

```ts
// before
import type { DeviceStoreServices } from "causalog/internal"          // "not public API"
Postgres.layer(registry, { tableName, trackPending: true })           // …and now there is a SyncQueue

// after: three public names in causalog/store, each a union an editor can expand
import type { Store } from "causalog/store"
//   Store.Core     = EventStore | EventStoreReader | EventStoreWriter | Sequenced | Prunable | AliasTable
//   Store.Hub      = Store.Core | SyncInbox | SyncStatus | DeviceLedger | QuarantineStore
//   Store.Device   = Store.Hub | SyncQueue | SyncWatermark
Postgres.layer(registry, { tableName })           // Layer<Store.Hub, Postgres.LayerError, PgClient>
Postgres.layerDevice(registry, { tableName })     // Layer<Store.Device, …>: the outbound queue's side table
Sqlite.layer(registry)                            // Layer<Store.Device, Sqlite.LayerError, SqlClient>
```

`ReducerSql` either joins `Store.Core` as a declared capability of the SQL stores or stays an implementation
detail that no test has to probe; the present middle (provided, untyped) is the worst of both.

**PG-3: roles, not flags.**

```ts
// before
Postgres.layer(registry, { tableName, live: false, migrate: false })

// after
Postgres.layer(registry, { tableName })                    // long-running owner: listens, migrates, backfills
Postgres.layer(registry, { tableName, schema: "check" })   // long-running, waits for the deploy's migration
Postgres.layerServerless(registry, { tableName })          // no LISTEN, no poll, no DDL; subscribe unavailable
```

`subscribe` on a serverless layer should then fail with a tagged error naming `layerServerless`, not be
"unavailable".

**PG-4: one word, in the namespace, taking what the layer takes.**

```ts
// before
import { applyStoreSchema, postgresStoreSchema, readStoreSchema } from "@causalog/postgres"
yield* applyStoreSchema({ tableName })

// after
yield* Postgres.migrate({ tableName })       // was applyStoreSchema
yield* Postgres.layout({ tableName })        // was readStoreSchema: what the database holds
Postgres.describe({ tableName })             // was postgresStoreSchema: objects and hash, no database
```

and one options value shared by the step and the layer, so they cannot disagree:

```ts
const store = Postgres.options({ tableName: "library_events" })
yield* Postgres.migrate(store)
Postgres.layer(registry, store)
```

`EventStoreSchemaPendingError` becomes `StoreLayoutPending` beside `StoreLayoutTooNew`.

**PG-5, PG-6.** Drop `liveNodesCreatedTotal` from the root or publish a `Postgres.metrics` record with every
metric the changeset names. Keep `describeSqlError` only if `PersistedStorageError` cannot carry `code` and
`position` as fields (better: it does). `onAppended` passes a `Position`.

**KV-1, KV-2, KV-3.**

```ts
// before
import { Kv, ListenableKeyValueStore, streamStateBacking } from "@causalog/kv"
Kv.layer(registry, { store: ListenableKeyValueStore.memory(), prefix: "shipping:" })
makeKVStreamStateStore(streamStateBacking(backing))

// after
import { Kv } from "@causalog/kv"
const backing = Kv.Backing.memory()                       // type Kv.Backing
Kv.layer(registry, { backing, prefix: "shipping:" })
StreamState.layerKv(backing)                              // takes the same port; no second KV interface
```

Metrics move to Effect `Metric` (as Postgres), or `onMetric` stays and the label helpers move under
`Kv.Metrics`.

**JL-1 to JL-3.**

```ts
// before
jsonLogicToPostgresWhere(rule, typeMap)            // column "data"
jsonLogicToSqliteWhere(rule, typeMap)              // column "payload"
matchesJsonLogic(rule, data)                       // throws JsonLogicError

// after
import { JsonLogic } from "json-logic-effect"
JsonLogic.toPostgres(rule, { fields, column: "payload" })
JsonLogic.toSqlite(rule, { fields, column: "payload" })
JsonLogic.matches(rule, data)                      // Effect<boolean, JsonLogicError>
JsonLogic.matchesUnsafe(rule, data)                // boolean; for the stores' hot path
class JsonLogicError extends Schema.TaggedError<JsonLogicError>()("JsonLogicError", { … }) {}
```

## Ideas

| Id | Idea | Cost | Breaks API? | Confidence | Finding |
|---|---|---|---|---|---|
| PG-1 | Public, expandable names for what a store layer provides (`Store.Core`, `Store.Hub`, `Store.Device`); annotate every layer's return type; export `LayerError` | S | additive | high | 1 |
| PG-2 | `Postgres.layerDevice` (or `layerQueue`) instead of `trackPending: true` | S | yes | med | 2 |
| PG-3 | Roles for `live`/`migrate`/`backfill`: `layer`, `{ schema: "check" }`, `layerServerless` | M | yes | med | 3 |
| PG-4 | `Postgres.migrate` / `.layout` / `.describe`, one word ("layout"), one shared options value | S | yes | high | 4 |
| PG-5 | Remove `liveNodesCreatedTotal`; fold `describeSqlError` into `PersistedStorageError` fields | S | yes | high | 5 |
| PG-6 | `onAppended` receives a `Position` | S | yes | med | 6 |
| SQ-1 | `Sqlite.layerDurableObject` (or a documented preset) carrying `maxBoundParameters: 100` | S | additive | low | 3 |
| SQ-2 | Explicit return type on `Sqlite.layer`; same `LayerError` export as Postgres | S | no | high | 1 |
| KV-1 | Rename the option `store` to `backing`; `Kv.Backing` type with `Kv.Backing.memory()` | S | yes | high | 7 |
| KV-2 | One key-value port: stream state takes `Kv.Backing`; fix the guide's `Kv.streamStateBacking` now | S | yes (docs fix: no) | high | 8 |
| KV-3 | One observability idiom across stores (Effect `Metric`), or `Kv.Metrics` namespace | M | yes | low | 9 |
| JL-1 | `JsonLogicError` as a `Schema.TaggedError`; `matches` effectful, `matchesUnsafe` for hot paths | S | yes | med | 10 |
| JL-2 | A `JsonLogic` namespace; drop the name prefix from every function | S | yes | high | 10 |
| JL-3 | Options object with a required (or equal-default) `column`; `ReadonlyMap` for fields | S | yes | high | 10 |

## Where the shipped API diverges from target-api.md

- §5 sketches `Postgres.layer({ registry, url, drivers })`: one options object, the connection inside it.
  Shipped: `Postgres.layer(registry, options)` over a separately provided `PgClient` (DR-70). Passing the
  sketch's object gives `'registry' does not exist in type 'SealedEventRegistry'`, which does not say "the
  registry is the first argument". The shipped shape is the better one for Effect users (the client stays
  `@effect/sql`'s); the target document should be corrected rather than the code.
- §5 imports stores as `import * as Postgres from "@causalog/postgres"`; shipped is a named `Postgres` export
  with loose functions beside it (finding 4).
- §5 names `Kv.layer({ registry, storage: MmkvStorage, … })`; shipped has `store`, and no driver for any real
  storage. "The package ships a memory backing and no driver" (`docs-site/guide/stores.md:52`) means a phone
  app's first task is an adapter the docs do not show.
- §7 uses `Memory.layerTest`, `Sqlite.layerTest`, `Kv.layerTest`, `Postgres.layerTest`. None exists; tests
  spell the client and the table by hand (`examples/company/test/stores.test.ts:80-99`).
- §5's `EventStore.for(registry)` (DR-03): every store layer takes `registry: SealedEventRegistry`, so
  `yield* EventStore` after `Postgres.layer(registry)` is `EventStoreShape<SealedEventRegistry<RegistryEvents>>`
  (seen in the type error above): the registry's tags are erased at the layer. Core's file covers the fix.

## Not verified

- Runtime behaviour of `migrate: false` against a database at an older layout, and the exact message of
  `EventStoreSchemaPendingError`; read from JSDoc only. No Postgres was running.
- Whether a `trackPending` mismatch between `applyStoreSchema` and the layer really stalls a `migrate: false`
  service; inferred from `ddlHash` covering `syncTable` (`packages/postgres/src/Schema.ts:108-119`).
- `Service not found: SyncQueue` as the literal runtime text for finding 2; the type-level half was checked.
- `module-analysis.md` §3.6–3.9 was not re-read for this file; overlaps with its store findings are possible.
