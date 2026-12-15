# The store contract and the memory store

Read at `bfffa9d5`. Root: the service `EventStore` (with `EventStore.for(registry)`), the types `EventId`,
`EventIdBrand`, `StoredEvent`, and eight store errors. `causalog/store`: 125 flat exports, the contract a store
implements and a tool author reads (`EventStoreReader`, `EventStoreWriter`, `EventStoreShape`, `Sequenced`,
`Prunable`, `Position` and its errors, `DraftEventChain`, filters as data, hashing, `AliasTable`, `ReducerSql`,
`ReadContext`, pending-chain helpers, the rest of the store errors). `causalog/memory`: `Memory.layer`. The store
packages (`@causalog/postgres`, `sqlite`, `kv`) are in [`05-store-packages.md`](05-store-packages.md).

Decided and not argued with here: the four contract rules (DR-A: missing parent refused, opaque positions,
explicit combinators, SQLite decodes) and rule 1′; the root holds what a model author uses and the contract is
`causalog/store` (DR-71); `EventStore.for(registry)` (DR-03).

Where this stands against the earlier study: `interface-redundancy.md` counted 709 exported declarations with one
root of 366. Today the core has 178 across three public entries (52 at the root), an API report with a budget
(`api/budget.json`, `pnpm api-report:check`), and one home per name. That work landed; what follows is what is
left.

## What reads well

- **`Memory.layer(registry)`, `Postgres.layer(registry, …)`, `Sqlite.layer(registry, …)`, `Kv.layer(registry,
  …)`**: one verb, the registry first, on every store. It is Effect's own name for the default layer
  (`research-notes.md` A3: 75 `export const layer` in `effect@4.2.1`).
- **Capabilities are services**: a program that needs `Sequenced` does not compile against a store that lacks it
  (`EventStore.ts:440-447`). That is the right use of the requirements channel.
- **`yield* EventStore.for(registry)`** gives the typed store, and a mismatch is a defect that names itself
  (`StoreRegistryMismatch`).
- **The error catalogue exists and is generated** (`api/errors.md`, 67 tags: kind, retryable, HTTP status, MCP
  mapping, sync verdict, meaning). Few libraries have one.
- **`MissingCausalParent { id, tag, backlink }`** carries exactly what rule 1 promised.

## What does not

### 1. `store.query` returns an Effect of a Stream, through four overloads

```ts
// EventStore.ts:347-384 (one of four)
<F extends FilterExpr<Reg>>(filter: F, options?: QueryOptions & Unbounded):
  Effect.Effect<Stream.Stream<StoredEvent<…>, PersistedStorageError>, PersistedStorageError>
```

A caller writes `const events = yield* Stream.runCollect(yield* store.query(filter))`: two `yield*`, two error
channels with the same error. Effect's own stream sources return the stream (`Stream.unwrap` hides the opening
effect). The four overloads select on `decode: false` and on whether bounds are given, and differ in the event
type and in one error; `subscribe` and `count` repeat the bounds split. `interface-redundancy.md` §2 asked for
"`query` with a decode option": it landed as overloads, not as two names.

### 2. What a layer provides has no public name

```ts
const layer = Memory.layer(library)
//    ^ Layer<DeviceStoreServices, never, never>
```

`DeviceStoreServices`, `SyncedStoreServices` and `SequencedPrunableServices` are exported only by
`causalog/internal` (`api/causalog.api.md`), so the type a user sees on hover cannot be imported or looked up,
and "does the memory store give me `Sequenced`?" is answered by reading `StoreCapabilities.ts`. The store
packages have the same gap (`05-store-packages.md` PG-1).

### 3. The store errors follow no one rule

Fifteen classes in `StoreErrors.ts`, four more in `Position.ts`, `EventHash.ts`, `Migrations.ts`,
`FilterMatch.ts`:

| | Examples |
|---|---|
| suffix `Error` | `EventNotFoundError`, `OptimisticLockError`, `PersistedStorageError`, `EventTagMismatchError`, `EventStoreSchemaPendingError`, `BacklinkMigrationError`, `PredicateEvaluationError` |
| no suffix | `MissingCausalParent`, `BacklinkMissing`, `InvalidBacklinkTag`, `PathAgreementViolated`, `DeprecatedEventEmitted`, `StoreRegistryMismatch`, `ContentAddressMismatch`, `PositionAhead`, `StoreLayoutTooNew`, `EventDeletionRefused`, `PayloadNotCanonical` |
| base `Schema.TaggedError` | 13 of them (can cross the wire) |
| base `Data.TaggedError` | `OptimisticLockError`, `EventNotFoundError`, `EventTagMismatchError`, `EventStoreSchemaPendingError`, `PathAgreementViolated`, `StoreLayoutTooNew` |
| base `Error` | `PredicateEvaluationError` |
| not an error | `UndecodableEvent` (a `TaggedClass` with `toDefect()`) |

The same fact has a different field name in each: the event is `id` (`MissingCausalParent`,
`EventNotFoundError`), `eventId` (`StoredPayloadUndecodable`) or absent; its tag is `tag`, `eventTag` or
`expectedTag`; the backlink is `backlink` or `backlinkKey`; the parent is `id` (in `MissingCausalParent`, where
`id` is the *missing parent's*, not the event's) or `targetId`. Four of the fifteen classes in `StoreErrors.ts`
have no `message`. `PersistedStorageError { message?, cause? }` is the catch-all for every driver failure, with
both fields optional and `cause: unknown`; Effect's own `SqlError` carries a tagged `reason` with `isRetryable`
(`research-notes.md` A6), and the Postgres package exports a separate `describeSqlError` to get at it.

`AppendError` is still spelled with the old product name: `OptimisticLockError | PositionFromAnotherInstance |
GraphStoreError | ChainExecutionError` (`EventStore.ts:249`; `GraphStoreError` is a `causalog/store` export).

### 4. Positions are opaque, except at the root

`OptimisticLockError` is a root export with `expectedSequence: number` and `actualSequence: number`
(`StoreErrors.ts:133-139`). `causalog/store` exports `sequencePosition(seq)` and the `Sequenced` capability, which
is the right place for numbers; the root error is the one leak a model author meets, and it is the error every
command can fail with.

### 5. Service keys are bare words

`Context.Service<EventStore, EventStoreShape>()("EventStore")`, `"EventStoreReader"`, `"EventStoreWriter"`
(`EventStore.ts:452-516`). Effect's shipped agent guide asks for keys that "include the package name and the
subdirectory path" (`research-notes.md` A2, `"myapp/db/Database"`), because the string is the run-time identity:
an application with its own `"EventStore"` service, or two copies of causalog in one bundle, collide silently.
The sync package has the same habit with a different scheme (`06-sync.md` SY-6).

### 6. `causalog/store` is flat, lower-case and mixed in audience

The root is namespaces (`Registry.define`). `causalog/store` is 125 bare names: services (`Sequenced`), types
(`QueryBounds`), and 20-odd free functions (`hashEvent`, `canonicalStringify`, `filterMatcher`, `matchesPayload`,
`windowContains`, `withAncestors`, `selectPendingChains`, `takeWithinBudget`, `chainBounds`, `readerOf`,
`writerOf`, `projectLayer`, `ghostTagOf`, `isInputSlot`, `isNodeRef`, `resolveLocalOnlyTags`, …). Three audiences
share it: someone *using* a store directly (`EventStoreReader`, `Position`, `DraftEventChain`), someone *writing*
a store (`projectLayer`, `readerOf`, `ReducerSql`, `StoreLayout`), and the sync package (`selectPendingChains`,
`AliasTable`). An agent asked to "read events by filter" has to find `EventStoreReader` among them.
`GraphStoreError` is a name from before the rename; `liveEventNodeSchema`, `GhostNode` and `ghostTagOf` use
words the vocabulary has since replaced ("stub", "known id").

### 7. The guide's first program uses the store untyped

`examples/getting-started/src/first.ts:14`: `const store = yield* EventStore` then
`store.registry.events`. The typed form, `EventStore.for(registry)`, is in the class comment and in no guide
page; `commands.test.ts:51` again uses `yield* EventStore` for `store.getById(returned)`.

### 8. Reading an event by id has two errors and no `Option`

`getById(id)` fails with `EventNotFoundError`; `getById(id, tag)` adds `EventTagMismatchError` (a
`causalog/store` export, so a root-only importer cannot name what it catches). Rule 1′ adds `BeyondHorizon`
later. A caller who wants "the event or nothing" writes `Effect.catchTag("EventNotFoundError", …)`, as the
library does itself (`Queries.ts:398`).

## Proposed shape

**Streams are streams (ST-1).**

```ts
// before
const events = yield* Stream.runCollect(yield* store.query(filter))
const raw = yield* store.query(filter, { decode: false })
// after
const events = yield* Stream.runCollect(store.query(filter))
const raw = store.queryEncoded(filter)          // the store author's and sync's read; no overload on a flag
```

`query`, `queryEncoded`, `subscribe`, `count`, each with one signature taking optional bounds; the error union is
the same with or without bounds (`PositionFromAnotherInstance` is simply never raised without one).

**Name what a layer gives (ST-2, with PG-1).** A public `Store` namespace of type aliases an editor expands and a
reader can import: `Store.Core` (`EventStore | EventStoreReader | EventStoreWriter`), `Store.Sequenced`,
`Store.Hub`, `Store.Device`. `Memory.layer(registry): Layer<Store.Device>` with the return type written out.

**One rule for errors (ST-3; see the main document's cross-cutting section).** Every class is a
`Schema.TaggedError`; names say what is wrong, without `Error` unless the name would otherwise be a noun for the
thing itself (`MissingCausalParent`, `EventNotFound`, `Conflict`); the shared fields are spelled once
(`event`, `tag`, `backlink`, `parent`); every class has a `message` that ends with what to do; storage failures
carry a `reason` (`"unavailable" | "constraint" | "timeout" | …`) and `retryable`, as `SqlError` does.

```ts
// before
new OptimisticLockError({ expectedSequence: 12, actualSequence: 14 })
//   message: "Expected 12 sequence number but got 14"
// after
new Conflict({ read: "CurrentAssignment", since: position })
//   message: "An event matching CurrentAssignment was stored after this command read it. Run the command again."
```

**Keys with the package's name (ST-4).** `"causalog/EventStore"`, `"causalog/EventStoreReader"`,
`"causalog/Sequenced"`, and the same scheme in every package.

**Split `causalog/store` by reader (ST-5).** Keep `causalog/store` for *using* a store (services, `Position`,
`DraftEventChain`, filter data types, errors: about 40 names) and move what only a store or sync author calls to
`causalog/store/authoring` (or leave it in `internal` with a stated stability). Older names (`GraphStoreError`, `GhostNode`,
`liveEventNodeSchema`) are renamed in the same pass.

## Ideas

| Id | Idea | Cost | Breaks API? | Confidence | Finding |
|---|---|---|---|---|---|
| ST-1 | `query`/`subscribe` return a `Stream`; `queryEncoded` replaces the `decode: false` overloads | M | yes | high | 1 |
| ST-2 | Public `Store.Core/Sequenced/Hub/Device` aliases; every layer's return type written with them | S | additive | high | 2 |
| ST-3 | One error rule: `Schema.TaggedError`, one suffix convention, shared field names, a `message` that says what to do, `reason` + `retryable` on storage failures | M | yes | high | 3 |
| ST-4 | Service keys `"causalog/<Name>"` in every package | S | yes (run-time identity) | high | 5 |
| ST-5 | `causalog/store` for users of a store; authoring helpers to their own entry; pre-rename names renamed | M | yes | med | 6 |
| ST-6 | `Conflict` at the root without sequence numbers; `OptimisticLockError` (with them) stays in `causalog/store` | S | yes | high | 4 |
| ST-7 | The guide's first program and tests use `EventStore.for(registry)` | S | no | high | 7 |
| ST-8 | `store.findById(id, tag?)` returning `Option`; `getById` keeps failing | S | additive | med | 8 |
| ST-9 | Each error's JSDoc and `message` link its row of the catalogue (`https://…/reference/errors#<Tag>`) | S | no | med | 3 |

## Where the shipped API diverges from target-api.md

- §5 imports stores as `import * as Memory from "causalog/memory"` and calls `Memory.layer({ registry })`;
  shipped: `import { Memory } from "causalog/memory"` and `Memory.layer(registry, options?)`.
- §5's `drivers: [Postgres.series]`, `Memory.layerTest`, `Sqlite.layerTest`, `Kv.layerTest` do not exist
  (`10-testing.md` TE-13 proposes the `layerTest`s).
- `BeyondHorizon` (rule 1′) is not exported yet; `Model.make` has `horizonOnly` and warns.

## Not verified

- What `String(error)` prints for the four `StoreErrors.ts` classes without a `message` getter.
- ST-1 against the Postgres store's live subscription, where opening the stream does real work that can fail
  before the first element; `Stream.unwrap` covers it, but the error then arrives on first pull.
- The count "about 40 names" for a user-facing `causalog/store` is an estimate from the report, not a worked list.
