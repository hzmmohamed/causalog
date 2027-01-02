# Queries, positions and tokens

**Status:** accepted by the owner on 2026-12-11 (DR-07). Written for review round 1 (finding C-02). It is todo
Q01's note and absorbs todo T26 (the positions design note); its acceptance settles both, and §4.1 lists the
signatures T27 changes. It gathers what was spread
over the interface evaluation §5.1 (option B), `target-api.md` §3, the Alchemy comparison §3 and
`dynamic-placement.md` §4.5, and decides the one thing they each designed separately: **where an answer is up
to**. Amended by review round 2 (R2A-05, R2B-05, R2B-09, R2B-10, R2B-12, R2C-16, R2C-18, R2C-20).

## 1. What a query is

A query is the one read concept. It has a name, parameters, **sources** (a filter expression computed from the
parameters) and a **fold**:

```ts
const { Query, Filter, Id } = Model.kit(library)   // definitions are typed by the registry they hang off

export const OpenLoans = Query.make("OpenLoans", {
  params: S.Struct({ book: Id("BookAdded") }),
  sources: ({ book }) => Filter.tag("BookLoaned", "BookReturned").tracesTo(book, { via: "book" }),
  fold: (f) => f.reduce(Loans.empty, Loans.apply),   // f is a fold kit typed by the sources' events
  result: Loans.Schema,
  bound: { events: 10_000 },              // optional: refuse or warn beyond it (section 6)
  freshness: Freshness.INTERACTIVE,      // optional: the latency requirement (section 7)
})
```

**Why the fold takes a kit** (finding R2B-10, checked with `tsgo` and `tsc` 5.9). Written as
`fold: Fold.reduce(init, (s, e) => …)`, the lambda's `e` infers as `unknown`: TypeScript does not carry the event
type from `sources` into a context-sensitive lambda nested in a separate generic call. `fold: (f) => f.reduce(…)`
with `f: FoldKit<Event<T>>` checks on both compilers, and so does `Match.exhaustive` inside it. The curried form
`Query.make(name, { params, sources }).fold(…)` is the alternative T04 measures. Likewise `Query`, `Command`,
`Filter` and `Id` come from the registry they are typed by (`Model.kit(registry)` or `registry.query(…)`), never
as free functions that would need one global registry.

**Sources and their template** (QL05, DR-79; one form since #503, QR-2). `sources` is a function of the
parameters. `Query.make` calls it once with a slot per parameter (typed as the parameter, so a slot of
`Id("CaseOpened")` traces only to `CaseOpened`); when the slots go only where ids go (`tracesTo`, `tracesToAll`,
`only`), the filter expression it returns is kept as data (`query.template`):

```ts
sources: ({ scan }) => Filter.tag("CaseResolved").tracesTo(scan, { via: "case.about" }),
```

Sources that read a slot (a property, a string, a payload value, a spread of its fields) throw on it, and sources
that pass a slot anywhere but an id (a window's bound, `.within({ from: since })`) would leave it unfilled: either
way they have no template, and are probed, as before. Every run calls the function; its watch shapes are read from the template: `Footprint.of`
neither calls its sources nor runs a command whose reads are all requirements over queries with templates. A
comparison (`===`, `typeof`, a test of truth) reads nothing, so the template of branching sources is one branch;
under `Queries.shadow()` each run checks the function's filter against the filled template and dies naming the
query when they differ. The `{ template: (p) => … }` form of before is refused.

From that one definition the library derives: the one-shot answer, the live answer, the requirement a command
pins (section 5), the selection a device or replica syncs, and, later, a materialised table as a policy.

**The notation** (QL07, `reducers.md` §7). The event DAG reads as a property graph: events are nodes labelled by
tag, payload fields are properties, backlinks are edges labelled by role key and pointing to the ancestor,
parameters are `$name`. `Query.describe(q)` prints any query so, and the Api shows it beside the query's
description; this note writes queries in it beside their TypeScript. `OpenLoans` above, its fold as a reducer
(the loans no return names, QL03a) rather than `reduce`:

```ts
sources: ({ book }) => Filter.tag(["BookLoaned", "BookReturned"]).tracesTo(book, { anyRole: "BookAdded" }),
fold: (f) => f.set("BookLoaned", "id").exclude("BookReturned", "loan"),
```

```cypher
CALL {
  MATCH (e:BookLoaned)-[*]->(:BookAdded {id: $book}) RETURN e
  UNION MATCH (e:BookReturned)-[*]->(:BookAdded {id: $book}) RETURN e
}
RETURN collect(DISTINCT CASE WHEN e:BookLoaned AND NOT EXISTS { (:BookReturned)-[:loan]->(e) } THEN e.id END)
```

**Folds** (`Fold.*`), each with a deterministic order over the sources:

| Fold | Answer | Order-independent by construction | Printed `RETURN` |
|---|---|---|---|
| `exists()` | `boolean` | yes | `count(e) > 0` |
| `count()` | `number` | yes | `count(e)` |
| `list(f)` | `ReadonlyArray<A>` in `(occurredAt, id)` order | yes (the order is part of the answer) | `e ORDER BY e.occurredAt, e.id` |
| `list({ at: "payload.at", … })` | the rows of selected values, in that order (DR-76: data, so fingerprinted) | yes | `e.at AS at, … ORDER BY e.occurredAt, e.id` |
| `reduce(init, step)` | `S` folded in `(occurredAt, id)` order | no: checked by `Verify.orderIndependent` (V04); `Model.make` warns `QueryFoldUnanalysed` | `reduce(s = init, x IN collect(e) \| step(s, x))` |
| the reducers below | | yes, by their laws | below |

`rows(handlers)` is not a fold kind (DR-75): a table is derived from reducers (QL03b) or declared (Q08).

**Reducers** (DR-79, QL03a; their design note is [`reducers.md`](reducers.md)). A fold may be a reducer, or a
record of them, from a closed set, each over one tag of the sources and reading a value through a selector string
(`"id"`, `"occurredAt"`, `"payload.<field>"`, `"parents.<key>"`), typed against the tag's events. From one
definition come the in-memory answer, one SQL statement per store (`ReducerSql`, provided by Postgres and SQLite:
`Queries.run` uses it), an incremental state for fold caches, a witness per field (`{ explain: true }`), an answer
schema (`Query.answer`: an `Option` is `null` on the wire, DR-77) and the printed pattern. `reduce` stays the
escape hatch, which `Model.make` reports as unanalysed.

| Reducer | Answer (empty) | Law | Witness | SQL (`FILTER (WHERE tag = T)`) | Printed | Kept warm as |
|---|---|---|---|---|---|---|
| `exists(T?)` | `boolean` (`false`) | semilattice | the first event | `count(*) > 0` | `count(CASE WHEN e:T THEN e END) > 0` | upsert, earliest wins |
| `count(T?)` | `number` (`0`) | monoid, once per event id | every event | `count(*)` | `count(CASE WHEN e:T THEN e END)` | `delta` |
| `sum(T, sel)` | `number` (`0`), integers only | monoid, once per event id | every event | `sum` | `sum(CASE WHEN e:T THEN e.f END)` | `delta` |
| `min`/`max(T, sel)` | `Option<A>` (none) | semilattice on `(value, stamp)` | the event | first of an ordered aggregate | `min(…)` / `max(…)` | upsert ranked by value |
| `latest`/`first(T, sel)` | `Option<A>` (none) | semilattice on `(occurredAt, id)` | the event | first of an ordered aggregate | `latest(…)` / `first(…)`, with a legend | upsert, LWW / earliest wins |
| `set(T, sel)` | `ReadonlyArray<A>`, sorted (`[]`) | semilattice (union) | the first event per value | distinct aggregate | `collect(DISTINCT …)` | insert-once per value |
| `r.exclude(R, key)` | `r`'s, over the events no `R` backlinks by `key` | semilattice (two grow-only sets) | the revoker per excluded event | `NOT EXISTS` over the same sources | `… AND NOT EXISTS { (:R)-[:key]->(e) }` in the `CASE` | two insert-once tables, anti-joined at read |
| `all({ a: r₁, … })` | `{ a: A₁, … }` | product | per field | one `SELECT` | `RETURN r₁ AS a, …` | one row |
| `groupBy(X, via, inner)` | `Record<Id<X>, R>` (`{}`) | pointwise | per key | `GROUP BY` the key's `backlink_paths` entry | the key leg to `(k:X)`, `RETURN k.id AS key, …` | the row key |

`(occurredAt, id)` is a total order every store can produce, so a `reduce` gives the same answer everywhere even
when it is not order-independent; what V04 checks is that it does not depend on *arrival* order.

**A fold's answer does not depend on who holds keys.** Personal values reach a fold only as opaque `Personal<A>`
(`personal-data.md` §4), so an answer is the same on the hub and on a phone without the key, and before and after
erasure. **On a copy**, a query whose leaf can select a tag the copy holds only as stubs fails with
`BeyondHorizon` (warned at `Model.make`), never with a silent empty or partial answer (contract rule 1′).

**Role paths.** A `tracesTo` leaf names the backlink path it follows (`{ via: "book" }`); path-free lineage is
`anyRole`. With actor backlinks on every act (identity decision 4), path-free lineage matches events where the
person appears in another role (finding B-10). A leaf must name a path when its target tag is reachable from the
leaf's tag by more than one backlink path; the stores match on the stored backlink paths, which Postgres, the
key-value store and memory already keep (SQLite gains them in T23). Decision register DR-06.

## 2. An answer

```ts
interface Answer<A> {
  readonly value: A
  readonly frontier: Frontier          // what the answer includes (section 4); until positions land (T27a), the
                                       // store head as a `Sequenced` value, replaced by a position in T27a
  readonly pendingLocal?: number       // on a device: how many of the folded events are not yet acknowledged by the hub
}
```

Provenance is available on request, not on every answer: `Queries.run(q, params, { explain: true })` answers with
the reference engine and adds `witness` (QL03a, `reducers.md` §3.4): per reducer the event(s) it came from (for
`exclude`, each excluded event and its first revoker), per `all` field and per `groupBy` key; for `list` and
`reduce`, every event folded.

## 3. Running

| Call | Meaning |
|---|---|
| `Queries.run(q, params)` | Fold the sources as of the store's current head |
| `Queries.run(q, params, { after: token })` | The answer includes every event the token names (read-your-writes) |
| `Queries.run(q, params, { upTo: frontier })` | The answer as of a frontier (used by `Verify` and by reproducible reports) |
| `Queries.watch(q, params)` | A stream of answers; one subscription per `(query, params)` however many watchers. Milestone 0.2 (U03), with its first consumers; 0.1 ships `run` only |

The reference engine (Q02) folds `store.query(sources)` in process; it is the oracle every faster path (fold
caches, SQL accelerators) is tested against.

## 4. Positions, frontiers and tokens: one family

Four designs of "up to where" existed: T26's opaque position, P06's key-vector positions, P09's commit tokens and
the evaluation's per-query frontier. They are one family, each a refinement of the one before:

| Value | Shape | Issued by | Used for |
|---|---|---|---|
| **Position** | opaque bytes with a store instance id; ordered within that instance | a store, on every append and read | `captureContext`'s `at`; `query({ from, upTo })`; subscription resume; a projector's checkpoint |
| **Frontier** | a map from source (a store instance, later a unit) to a position | an answer; a replica | "this answer includes everything up to these positions" |
| **Commit token** | a frontier restricted to the writer's source, plus the ids written | a command's result | `run(…, { after: token })` |
| **Key frontier** (later, placement) | per conflict key: `(unit, epoch, position)` | a placement unit | contexts that leave a store (P06) |

Decisions, which T27 implements:

- `Position` is opaque to callers and comparable only within one store instance. A store with a total order
  issues its sequence number inside it (`Sequenced` keeps the numeric view as a capability, contract rule 2). The
  key-value store issues a vector of per-writer heads it already tracks (KV near 578-597); its comparison is the
  pointwise order.
- `captureContext` returns `{ at: Position, … }`; `append({ validatedAgainst })` asks "any event matching the
  pinned expression after `at`?". `AppendResult.lastSequenceNumber` becomes `position`.
- A store instance id changes on restore from backup, so positions from before the restore are refused
  (`PositionFromAnotherInstance`), never silently compared.
- **Read-your-writes waits by position, not by id presence** (finding B-08). A token carries the writer's position
  per source; a replica answers once its applied position for that source has passed the token's, and a feed
  sends watermarks past events its filter drops. Checking that the token's ids are held is only a fast path. So a
  replica whose feed filters the written event out, or a reader not allowed to receive it, does not hang.
- On one store (milestone 0.1) the token's frontier is one position, and `after` needs no waiting: the engine
  reads at or past it. Across replicas (placement) the same token works unchanged.
- **Tokens written on a device.** A token a device issues names the device's own store instance, which the hub
  cannot wait on. The sync acknowledgement returns a hub token for the events it admitted, and the client swaps
  its local token for it.
- **Tokens that cannot be met fail fast.** A token naming a position beyond the issuing source's known head is
  refused at once (`PositionAhead`), and one naming a source the reader does not know fails at once, so a forged
  token never holds a server wait until its timeout.
- A token crosses the wire in a header the generated client sets. (RouteLab's `x-required-event-seq` becomes it
  at RouteLab's migration milestone, `docs/plans/routelab-migration.md`.)

### 4.1 Signatures T27 changes (R2C-21)

Every exported function, method or type in `packages/causalog/src` whose signature changes when positions
land, found on 2026-12-11 by grepping for `lastSequenceNumber`, `atSequence`, `fromSequence`, `sequenceNumber`
parameters, `CursorToken`, `captureContext`, `queryStream(`, `queryCount(`, `subscribe(` and
`getLatestSequenceNumber`. The key-value store is left out (KV00; T27d is 0.2). T27a adds the new forms in the
contract and the memory store and moves the callers; T27b and T27c implement them in Postgres and SQLite; T27c also
removes the old positional arguments (plan, R2C-04). The numeric view stays as the `Sequenced` capability (contract
rule 2), which T28 moves. Where this section's §4 does not settle a shape, the row says "decided by T27a's PR".

| Symbol (file) | Today | After T27 | Changed by |
|---|---|---|---|
| `CursorToken` (`Cursor.ts`, exported from `index.ts`) | branded `string`, the store's private envelope; a foreign token replays from the beginning | `Position` in `Position.ts`: opaque, carries the store instance id, ordered within that instance | T27a |
| `CursorEnvelope`, `encodeCursor`, `decodeCursor`, `sequenceStart` (`Cursor.ts`, `@internal`) | `seq` and `kv` envelopes; `sequenceStart(from, instanceId, cutoff): number` | `Position`'s encoding, `seq` only in 0.1 (the `kv` envelope goes with KV00); names decided by T27a's PR | T27a |
| `sequenceCursor` (`Cursor.ts`; exported from `memory.ts`, `postgres.ts`, `sqlite.ts`) | `(seq: number) => CursorToken` | builds a `Position` from a sequence number on a `Sequenced` store; name decided by T27a's PR | T27a |
| `SubscribeFrom` (`Cursor.ts`) | `CursorToken \| "beginning" \| "now"` | `Position \| "beginning" \| "now"` | T27a |
| `Delivered<N>` (`Cursor.ts`) | `{ event, cursor: CursorToken }` | carries a `Position`; field name decided by T27a's PR | T27a |
| `FineGrainedContext<Reg, F>` (`FineGrainedContext.ts`) | `{ streams, atSequence: number, filters }` | `ReadContext<Reg, F>` in `ReadContext.ts`: `{ streams, at: Position, filters }` | T27a |
| `EventStore.captureContext`, `EventStoreReader.captureContext` (`GraphEventStoreClient.ts`) | `(filters: F) => Effect<FineGrainedContext<Reg, F>, PersistedStorageError>` | `(filters: F) => Effect<ReadContext<Reg, F>, PersistedStorageError>`, `at` issued by the store | T27a (memory), T27b, T27c |
| `EventStore.append` (`GraphEventStoreClient.ts`) | `options?: { validatedAgainst?: FineGrainedContext<Reg> }`; conflict = an event matching the pinned filters past `atSequence` | `options?: { validatedAgainst?: ReadContext<Reg> }`; conflict = an event matching the pinned expression after `at`; a context from another instance fails with `PositionFromAnotherInstance` | T27a (memory), T27b, T27c |
| `AppendResult.lastSequenceNumber` (`GraphEventStoreClient.ts`) | `lastSequenceNumber: SequenceNumber` | `position: Position` | T27a |
| `EventStore.queryStream`, `EventStoreReader.queryStream` (`GraphEventStoreClient.ts`) | `(filters, maxSequenceNumber?: number, fromSequenceNumber?: number, options?: ReadOptions)` | bounds `from` and `upTo` as `Position` (§4's `query({ from, upTo })`; the rename to `query` is T28's); the argument shape decided by T27a's PR | T27a adds; T27c removes the positional numbers |
| `EventStore.queryEncodedStream`, `EventStoreReader.queryEncodedStream` (`GraphEventStoreClient.ts`) | `(filters, maxSequenceNumber?, fromSequenceNumber?)` | as `queryStream` | T27a adds; T27c removes the positional numbers |
| `EventStore.queryCount`, `EventStoreReader.queryCount` (`GraphEventStoreClient.ts`) | `(filters, maxSequenceNumber?, fromSequenceNumber?)` | as `queryStream` (`count` is T28's name) | T27a adds; T27c removes the positional numbers |
| `EventStore.subscribe`, `EventStoreReader.subscribe` (`GraphEventStoreClient.ts`) | `options?: SubscribeOptions` with `from?: SubscribeFrom` (a `CursorToken`) | `from` takes a `Position`; whether a position from another instance replays from the beginning (today's cursor contract) or fails with `PositionFromAnotherInstance` (§4) is decided by T27a's PR | T27a (memory), T27b, T27c |
| `readContext` (`ContextReads.ts`) | `capture: (filters) => Effect<FineGrainedContext<Reg, …>, PersistedStorageError>` | `capture` returns a `ReadContext`; replays at `at` | T27a |
| `CommandDefinition.execute` (`CommandBuilder.ts`) | returns `Result<SequenceNumber, CommandDomainError>` (the append's `lastSequenceNumber`) | returns the append's `position` or a commit token: decided by T27a's PR | T27a |
| `PositionFromAnotherInstance` (new error) | — | refused comparison of a position from another store instance | T27a |
| `FetchByFilter` request `cursor` (`SyncRpc.ts`, read in `SyncServer.ts`) | `string` parsed with `parseInt` as a sequence number | the same `string` on the wire, holding an encoded `Position`; an unreadable or foreign one is refused | T27a |

Decided by T27a's PR (PR65): the encoding is `Position.ts`'s versioned `seq` envelope (`PositionEnvelope`,
`encodePosition`, `decodePosition`; `sequenceStart` keeps its name); `sequenceCursor` is `sequencePosition`, which
builds a position without an instance id that a sequence store reads as its own (the `Sequenced` view);
`Delivered`'s field is `position`; reads take a `QueryBounds` `{ from?, upTo? }` (`from` exclusive, `upTo`
inclusive) in the slot of `maxSequenceNumber`, as an overload whose only extra error is
`PositionFromAnotherInstance`; and `subscribe` from another instance's position replays from the beginning, as
today's cursor contract does (delivery is at least once, and a replay compares nothing). `ReadContext.atSequence`
and `AppendResult.lastSequenceNumber` stay, deprecated, beside `at` and `position` until T27c. `CommandDefinition.execute`
and the `FetchByFilter` cursor are the callers' half (PR67).

Decided by the callers' half (PR67): `CommandSuccess.position` is the append's `Position`, and with `ids` it is the
commit token; `Answer.frontier` is the head as a position (an empty context's `at`). The `FetchByFilter` cursor is
`sequencePosition` of the page's last event; one that does not decode is refused. Code that keeps integer checkpoints
on a `Sequenced` store (the relational projectors, the sync hub) reads by `sequenceRange({ after, upTo })`, so the
Postgres and SQLite stores read position bounds from PR67; their conflict check moves onto `at` in T27b and T27c.

Decided by read-your-writes on one store (PR70, Q03): the token `run` takes is `{ position }` (`Queries.CommitToken`),
so a command's result is passed as is; the ids it carries are the replica fast path and unused on one store. The
unknown-source error is `PositionFromAnotherInstance`, the error a read bounded by another instance's position already
fails with. `after` and `upTo` are exclusive: an answer as of a frontier before the token could not include its writes.

Callers T27a moves without an exported signature of their own changing: `CommandBuilder.ts` (`atSequence` in the
span attribute, `lastSequenceNumber` from the append), `InMemoryProjector.ts` (`queryStream(filters, undefined,
startSeq)`), `SyncServer.ts` (`queryCount` and `queryStream` with `fromSeq`), `RelationalProjector.ts`
(`sequenceCursor(checkpoint)`, `queryCount(filters, frontier, checkpoint + 1)`), and `projector/CatchUp.ts`,
`projector/Feed.ts`, `projector/Runtime.ts` and `projector/testing.ts` (`queryStream(filters, upTo, after + 1, …)`).
A relational projector's checkpoint stays an integer on a `Sequenced` store, as the read-your-writes protocol needs.

Checked and **not** changed by T27: `getLatestSequenceNumber`, `subscribeToLatestSequence`, `safeFrontier` and
`safeFrontierChanges` are the numeric view; they stay on `Sequenced` and T28 replaces them with `head`.
`readRange` (`RangeReadOptions.after`/`upTo`) and `unregisteredTagsBetween(after, upTo)` are numeric reads of a
`Sequenced` store. `sequenceNumber` on `BasicLiveEventNode`, `EncodedEventNode` and `UndecodableEvent` is a field,
not a parameter; §4 does not move it (T29 reshapes the event type). `SequenceNumber` the type stays; T28 deletes
the `SequenceNumberSchema` value.

## 5. Requirements are queries

A requirement is a predicate over a query's answer, with an error:

```ts
export const BookNotOnLoan = Requirement.make("BookNotOnLoan", {
  over: OpenLoans,
  holds: (loans) => loans.length === 0,
  fails: ({ book }) => new BookAlreadyLoaned({ book }),
})
```

Its pinned sources are the query's sources, so a command's consistency boundary is exactly what its requirements
read (contract rule 3). Requirements never see the actor (identity-and-access item 7).

**`resolve` reads are narrowed** (finding B-14). Today a requirement's `resolve` step gets the full reader, and
the filters it builds from "the current X" are not pinned. In the query design, inputs to a requirement's
parameters can be computed only from `getById` and backlink walks (immutable facts); a read of a mutable answer
must be its own pinned query. The reader type says so, which turns today's comment into a type.

## 6. Bounds

A query may declare `bound: { events }`. Beyond it `run` fails with `QueryBoundExceeded` unless the query has a
materialisation policy (0.3), and `Model.make` warns about an exposed query with neither a bound nor a policy.
This is how "never wait on catch-up" stays honest: a cold fold over a million events is refused, not slow.

Built in Q07's first half (PR163, #202):

- **What counts** (Q07-2, the owner's answer and its round-1 ruling): the events the answer covers, counted as the
  reference engine reads them (the events the sources select up to the frontier), so a source that matches few events
  of a large store is not refused. Every engine counts: the reference fold and `{ explain: true }` count what they
  read; a reducer answered by SQL counts the same events with a `count()` statement at the same frontier, before its
  answer; a fold cache counts a read from scratch (a miss, a dropped or behind entry, a refold). Only a warm answer
  and a cached advance (the events after the entry's frontier) are exempt. `watch` is not refused. The error carries
  the query's name and its bound, and is 422 on the wire (`operations.md` §3). A bound is a whole number of events,
  0 or more; `Query.make` throws on any other.
- **The policies** (`Materialize`, on the root, Q07-5, Q07-6), given as `materialize` to `Query.make`: `lazy()` (no
  warm table; a fold cache in context keeps the state), `warmOnActivity({ idle })` (the warm table kept from the first
  read until `idle`, 15 minutes by default, passes with no read; Q07-4) and `alwaysWarm()`. Any policy lifts the bound
  and stands in for one in `QueryUnbounded`. Its kind, not its idle time, is part of the fingerprint (§10).
- **Running them** (Q07-3, T45c #512): `Warm.layer(model, { schema })` from `@causalog/projection-postgres` (T45-2)
  runs the warm projectors (`reducers.md` §5) the `alwaysWarm` and `warmOnActivity` queries ask for, and provides
  `WarmFolds`: the core's root never reaches the projector runtime (T43). Each warm query has its own projector, with the id
  `warm_<table>`, after its main table `w_<name>_<fingerprint>`: a query whose fold, sources or policy's kind (not its
  `idle`) change in a later deployment gets a new table and a new projector that replays from the start (the old ones are left as they
  were), so a table is never behind a checkpoint that is not its own. Their leases share one session (the process's
  `LeaseSession`, else the layer's own). An `alwaysWarm` query's projector runs for the layer's life; a
  `warmOnActivity` one starts on a read (the other engines answer that read) and is interrupted once `idle` passes
  with no read, in standby as when live, not counting its setup or replay. A run that ends on its own (a poisoned
  event) starts again on the next read. A read answers from the tables only when the projector's checkpoint is exactly the
  frontier's sequence, before and after the rows; the projectors' idle tick is 250 ms, so the checkpoint follows the
  head past events no warm query reads. Without the layer the policies are declarations and the other engines
  answer.
- **Without a lease** (L08a, #673): `Warm.projectors(model, { schema })` gives each `alwaysWarm` query's projector
  as a catch-up unit a drain steps, for a function host. Its freshness is the policy's as a tier (1 second or less
  INTERACTIVE, the default 5 seconds NEAR), and `Warm.layer` gives its projectors the same, so both record one setup
  and either takes the other's tables over. `Backfill.run` (`@causalog/projection-hosting`) sets the units up and
  fills them at deploy. A `warmOnActivity` query has no unit: a drain does not see its reads.
- **Old generations** (#665's first point, L08a): `Warm.leftovers(model, { schema })` lists every warm projector
  (`warm_w_…`) with a checkpoint or setup record in `schema` that the model no longer keeps, with its tables
  (`w_…` and `w_…__…`), and changes nothing; `Warm.drop(leftover, { schema })` drops its tables, checkpoint, setup
  record and passed-event rows in one transaction, taking no lease (a process still on the old model then answers
  from its other engines). When to drop, one deploy later (batch 12, Q-6), is the deploy resource's (L08b).

## 7. Freshness per query (finding C-23)

`freshness` moves from projectors to queries. Each query with a materialisation policy reports one metric,
`lag / requirement`, with a health state (`ok`, `late`, `stale`), and that replaces the per-projector freshness
gauges. Span and metric names follow `docs/architecture/operations.md` §2.

As built (Q09): the requirement is the warm policy's, `Materialize.alwaysWarm({ freshness })` or
`warmOnActivity({ freshness })`, 5 seconds (NEAR's) when none is given. A query's lag is the time since the oldest
event of its tags past its warm table's checkpoint was appended, 0 at the head. Its health is `ok` up to 1× the requirement,
`late` above 1× and `stale` above 3×. `Warm.health(model)` from `@causalog/projection-postgres` reads it per warm
query, and `Warm.layer` sets the gauges `causalog_query_lag_ratio{query}` and `causalog_query_health{query}` (0 ok,
1 late, 2 stale) from the same reading. Only warm queries report: a lazy query, or one with no policy, is answered at
the head, and a `warmOnActivity` query reads 0 before its first read and after `idle` stopped its projector. When a
read starts it again with events appended meanwhile, it reads its table's true lag, often `stale`, until the
projector catches up, though the fallback answers its reads at the head all along. A run that ended on its own (an
event its handlers cannot write) is not stopped: its lag grows until a read starts it again. The lag runs from the
event's first append (`persistedAt`), in whichever store that was: an event replicated by sync keeps its device's
time, not its arrival here (that is `synced_at`, which reads do not carry). So a device that reconnects with an hour
of offline events makes the warm queries over their tags read about an hour behind, `stale`, until their
projectors take them. A given requirement is part of the query's fingerprint (DR-76); a policy given none keeps the
fingerprint it had.

## 8. Reactions (finding C-14)

"When X happens, do Y" is a reaction:

```ts
export const RemindOverdue = Reaction.make("RemindOverdue", {
  on: Filter.tag("LoanBecameOverdue"),
  run: (event) => Commands.run(SendReminder, { overdue: event.id }),
})

export const Live = Reaction.layer([RemindOverdue], { key }).pipe(Layer.provide(Reaction.layerCursorMemory))
```

The emitted events take the trigger's `occurredAt` (unless the handler dates them itself), and their nonces and
salts derive from a seed computed from the trigger and the reaction's name, `HMAC-SHA256(key, triggerId ‖ name)`
(`spec/event-id.md` §4.1, §5), so a retry, a duplicate delivery or a second replica running the same reaction
produces the same ids: exactly-once append comes from content addressing, with no outbox table. That holds only
under those derivation rules (decision register DR-33). The emitted events backlink the trigger when the handler
gives that backlink: the registry declares it, as in the example. What the run does outside the store (an email, an
HTTP call) is at least once.

As built (#231): `Reaction.layer(reactions, { key })` runs each reaction on its own fiber for as long as the layer
is open, over `subscribe`, with its cursor from `Reaction.Cursor`, saved after each event. The key is at least 32
bytes, checked when the layer is built. A command the run starts reads the reaction's seed and the trigger's
`occurredAt` from the pipeline (`CommandBuilder`), and a run starts one command per event: a second command would
share the seed, so the run stops there (write a second reaction, or one command whose chain emits both events). A
run acts as the system actor `reaction/<name>` unless the context gives one.

- **Where it starts.** A reaction with no cursor starts with the next event stored after the layer opens, or with
  the store's first event when made with `from: "beginning"` (Q-2); once it has a cursor, from there.
- **How it ends an event.** Success, or a command's refusal (logged), moves the cursor. A store that cannot be
  reached, a busy store or an append conflict is retried with a growing delay. Any other failure stops that
  reaction at that event: `Reaction.status` answers `Stopped` with the event's id and tag and the message, the
  other reactions go on, and the next start tries the event again (Q-3).
- **Cursors.** `Reaction.layerCursorMemory` lives as long as its process. `ReactionCursor.layer({ schema })`
  (`@causalog/projection-postgres`) keeps a row of the schema's `projection_checkpoints` under the reaction's name,
  fenced by its epoch, and runs each reaction while the process holds the projectors' lease on it: one replica
  runs it, the others answer `Standby` and take over from the cursor. A reaction named like a projector set up in
  that schema (`projection_setup`) is refused before it takes the lease: the two would share a row and a lease. A
  cursor on SQLite is not built.

In the command explorer (#232, `@causalog/testing`): `Explore.run`, `Explore.walk`, `Explore.replay`, `Rules.check`
and `Verify.model` take `reactions`. Each event a sequence appends that a reaction's filter matches is a step the
search may take next or after other commands, one step of the depth, given at most twice per sequence (a second
delivery). The run's command drafts with a seed derived from the trigger and the reaction's name and takes the
trigger's time, as under `Reaction.layer`, so every replay sees the same ids; a plain command's seed there derives
from its name, input and logical time. A reaction's reads are not captured, so it sleeps in no sleep set, and once
a command can set one off no command is skipped as outside the rules' cone. A story's `react(reaction, ref)` is the
step, and the counterexample's story and DAG name its trigger. Reactions on merged replicas are not explored.

Schedules are reactions to time-bucket events appended by a `Schedule` port; bucket tags declare
`identity: { key: ["bucket"] }`, so every replica's port appends the same event.

As built (#674): the port is `Reaction.schedule(tag, { events, every, missed? })`, run by
`Reaction.layerSchedules([...])` on every replica (it is not named `Schedule`, which every Effect program imports from
`effect`). The key alone is not enough, since `occurredAt` is part of the id: each event is stamped with its bucket's
start, so two replicas that record one period at different moments draft one id. `every` is a duration counted from
the epoch, or a `Cron` with a time zone (one with none is refused: each host would read it in its own). The tag declares `payload: { bucket: S.String }` alone, no required backlink and
`oneFactPer: ["bucket"]`, or `Reaction.schedule` throws. After a stop, a schedule records each period since the
latest bucket its tag has in the store, oldest first, or only the current one with `missed: "latest"`; a failed
append is retried with a growing delay. Long-running sagas with
compensation are not offered; a process that needs one is modelled as request events and reactions. Milestone
0.3 (RX01–RX03), because a durable cursor and a host to run it on come with the serverless work.

## 9. Client bindings and offline answers (finding C-15)

`@causalog/atom` (UI01, milestone 0.2) gives `Atoms.local(runtime).query(query, params)`, backed by the
in-process engine on a device or browser store, and `Atoms.client(api, client).query(query, params)`, backed by
the surfaces' `watch`; equal parameters give the same atom. Its value carries `position`, `pendingLocal` and
`provisional` (a sync time comes when a store records one). A command atom returns the token and makes dependent query atoms read after it. On a device an
answer is **provisional** while `pendingLocal > 0`; a request event the hub later rejects shows as a rejection
event in the same query, not as a rollback (UI02 documents the pattern).

## 10. The registry of queries

`queries.add(q)` builds a typed registry, as T35 does for commands (Q05, milestone 0.1: a typed registry only).
Later, if modules land, modules contribute queries and R07's merge covers both. The surfaces (U01, U02) take exposed queries from it from the start. A query's **fingerprint** (its
sources' shape and, for a fold whose logic is data, its spec and the revision count of each tag it reads; DR-76)
is in the deployment manifest (L02), so a changed fold is a visible change and, under a materialisation policy, a
replay. A fold whose logic is a function (`list(f)`, `reduce`) has no declared version: it is never kept beyond
one process.

## 11. What comes later

| Later | Todo | Milestone |
|---|---|---|
| Fold-state caches at a frontier ("cache fold states, never answers"): built, §11.1 | Q06 | 0.3 |
| Materialisation policies (`lazy`, `warmOnActivity`, `alwaysWarm`): declared and lifting the bound, §6, kept by `Warm.layer` (#512); the SQL accelerator, shadow-read tested: built, §11.2 (#461) | Q07 | 0.3 |
| Declared projectors as queries kept warm, byte-compatible tables | Q08 | 0.3 |
| Freshness metrics per query | Q09 | 0.3 |
| Access paths for storage classes (`Query.requireIndexed`) | SC10 | later |
| Composition and joins across queries (evaluation option C) | — | later |

### 11.1 Fold-state caches (Q06)

A `Queries.FoldCache` in context (`Effect.provide(Queries.FoldCache.layerMemory())`) makes `Queries.run` keep the fold's **state**, never its answer, at the frontier it answered
at, and advance it next time: it reads only `query(sources, { from: frontier, upTo: head })` and folds those events
in. An entry is a function of the log up to its frontier and of its key, nothing else
(`docs/history/2026-10-28-read-side-without-postgres-and-plan-algebra.md` §4): there is no invalidation, only
advancement, and authorisation, when it lands, is applied to the answer after the state is read.

- **Key**: a hash of the query's fingerprint (`Deployment.queryFingerprint`, so a changed definition is a new key),
  its fold (the spec, for a fold whose logic is data; otherwise a process-local number, as the fingerprint does not
  hash a function: such a state never outlives the process, DR-76) and its encoded parameters. Parameters that do
  not encode are not cached.
- **Fold kinds** (`Fold.incremental`, `{ empty, advance, answer }`): the cache never looks inside a state. `exists`
  and `count` add; `list` keeps its values with their `(occurredAt, id)` stamps and merges new ones in, so it stays
  sorted; a reducer (QL03a) plugs in as its triple (`reducers.md` §3.2): `empty`, `add` over the new events (in
  one copy of the state), `answer`, its laws (§3.1) being what makes advancing sound. A `groupBy` whose paths
  pass through ancestors reads them by id with the new events.
- **The soundness rule**: advancing is sound only for folds whose answer does not depend on arrival order.
  `exists`, `count`, `list` and the reducers always advance (`count` is applied once per event: the events after a
  frontier are disjoint from those before it). A `reduce` advances only if every new event sorts after the last
  `(occurredAt, id)` its state folded; otherwise (a late event with an earlier `occurredAt`, as offline sync
  delivers) it is **refolded from scratch** and stored.
- **Positions**: a frontier from another store instance (a restore from backup, `PositionFromAnotherInstance`) drops
  the entry and refolds; a run asked for an earlier frontier (`upTo`) than the entry's folds from scratch and keeps
  the entry; read-your-writes (`{ after: token }`) is checked against the head first, as without a cache.
- **Observability**: each cached run annotates its span with `foldCache.outcome` (`miss`, `advanced`, `refold`,
  `dropped`, `behind`) and counts it in `causalog_fold_cache_total{outcome}`.
- **The port**: `FoldCacheShape` (`get`, `set`, `delete`, `clear`) never fails, so a missing or unreadable entry
  costs a read, never a wrong answer. `FoldCache.layerMemory({ capacity })` keeps entries in process, least recently used
  evicted first. A store-kept cache needs states that serialise and keys without the process-local fold number:
  the reducers' keys have none (QL03a); their states serialising is QL03b's.
- **Not seen by advancement**: pruning (`Prunable.deleteEvents`) changes the log under a frontier; a host that
  prunes clears its cache (`clear`).

Tested: on memory, SQLite and Postgres, a cached `run` answers as an uncached one over generated histories (V01)
appended one event at a time in sampled arrival orders and run between random chunks, late events included
(`@causalog/testing`, `conformance/foldCacheContract.ts`); the refold, drop and read-your-writes paths are
cases of their own.

### 11.2 The SQL accelerator and the shadow read (Q07)

The reducers' SQL is the store's (QL03a, `reducers.md` §4): a reducer fold needs no accelerator of its own. A `list`
or `reduce` fold is a function, which no store can translate, so it may declare one:
`Query.make(…, { accelerate: Accelerate.sql((ctx) => effect) })`. `ctx` holds `dialect` (`"postgres" | "sqlite"`),
`table` (the store's events table), `params` and `upTo` (the frontier). The effect reads `SqlClient`, which
`run` provides from the store. `ReducerSql` names the dialect, the table and the client, and a store without them
answers by the reference fold. `run` uses the accelerator where it would use a reducer's SQL: when the store provides
`ReducerSql` and no fold cache applies. A bound is still counted by the `count()` statement at the same frontier
(§6). A failure of the accelerator is a defect of the run. `Query.make` throws on an accelerator for a reducer fold.

The shadow read is a layer, `Queries.shadow()`. Under it, `run` answers by its engine (`sql`, `accelerator`,
`warm` or `foldCache`) and by the reference fold at the same frontier, compares the two with `Equal.equals`
(structural, so options, times and nested records compare by value), and dies with `ShadowReadDiffered { query,
engine, answer, reference }` when they differ. It is a defect, in the error catalogue and in no error channel. The
reference fold answers alone and is not compared with itself. The shadow is off unless the layer is provided. It
doubles every read, so production never runs it.

Tested: every company query, shadow-read, answers as the reference over generated histories on memory, SQLite and
Postgres, its reducers answered by SQL (`examples/company/test/shadow.test.ts`); a planted difference in the
reducers' SQL and in an accelerator dies naming the query and both answers, and without the shadow `run` reads once
(`packages/sqlite/src/test/ShadowRead.test.ts`).

### 11.3 Declared projectors as queries (Q08)

DR-75 leaves two kinds of table: derived from reducers (QL03b, the warm tables above) and declared, written by a
projector's handlers. `Projector.query(projector, name, { params, read, description?, answer?, materialize? })`
(`@causalog/projection-postgres`) reads a declared projector's tables as a core `Query` with `declared: { projector,
declaration }` and no fold to run. `read` is `(params) => Effect<A, E, SqlClient>`.

- **Answered by the warm layer only.** `Warm.layer` keeps the projector under its own id and schema (not a `warm_`
  projector), one run for every query of the model over it: `alwaysWarm()` by default, `warmOnActivity` when every
  query over it asks so (the shortest `idle`). `WarmFolds.declared` runs the read and reads the checkpoint in one
  read-only, repeatable-read transaction, so the answer is the tables' at that checkpoint; a first read waits for the
  projector's setup to make one. Inside a caller's transaction on the same client the isolation is the caller's (a
  savepoint cannot set it), so the checkpoint is read before and after the read, which runs again until the two
  agree: at most 10 passes, the n-th pause 20 ms × n, then a `StorageFailure` naming the query. Under a
  repeatable-read caller the first pass agrees; under read committed, a projector committing back to back can use up
  the passes. A SQL failure of the read is a `StorageFailure`, another failure a defect.
- **The frontier is the checkpoint.** `run` answers at the projector's checkpoint (the head's position with the
  checkpoint's sequence), which may be behind the head. A token (`after`) past it fails with `PositionAhead`: the
  tables do not include it, and the answer is never given behind it. `upTo`, `explain` and `watch` are refused (a
  defect): the tables hold one frontier, and there is no fold.
- **Unserved without the layer.** No `WarmFolds` in context, or one that does not keep the query: `QueryUnserved {
  query }`. It is in `run`'s error type only for a query whose type has `declared`.
- **Fingerprint.** `declared` (the projector's id and its declaration as data: schema, tables, events, version) is
  part of `Deployment.queryFingerprint`; the read function is not (DR-76). `Warm.health` reports the query, its lag
  read from the projector's checkpoint and its tags.

Tested: `packages/projection-postgres/src/test/DeclaredQuery.pg.test.ts` (#203): answers at the checkpoint equal to
a reference fold's, a lagging projector's frontier and health, the token past it refused, the fingerprint, and
`QueryUnserved`.

## 12. Worked example

RouteLab's `packages/commands/src/lineage.ts` folds ("still in the network", "not archived", "not retracted") are
each a query over `Filter.tag(created, retracted, archived).tracesTo(entity, { via })` with `Fold.reduce`, and the
preconditions built on them become requirements over those queries. The migration plan lists them.
