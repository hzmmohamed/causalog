# Reducers: the analysable fold

**Date:** 2026-12-13. **Status:** **Accepted by the owner on 2027-01-01** (todo QL01, issue #236; batch 12, Q-8,
taking the recommended answer: accepted as built). DR-75, DR-76 and DR-77 were decided by the owner on
2026-12-13 (§8.1; DR-76 as revised in `query-decisions-explained.md` §2, which replaces §6.3's `foldVersion`).
Built in memory by QL02 and, as the public fold kit with SQL on Postgres and SQLite, by QL03a (§10 lists what
QL03a changed), and kept warm by QL03b (§11). The names were brought up to the API of 2027-01-01 on acceptance
(below). It settles the decision DR-79 took in direction (`query-language.md` §5, items 1–4): a query's fold may be a record
of **reducers** from a closed set, from which the in-memory answer, one SQL statement per store, an incremental
state, a witness per field and a printed pattern all follow. It is written for the todos that build from it
(QL02, QL03a, QL03b, QL07) and for T36a, which is built beside it and reads §5. Three points need the owner and
carry new decision ids (DR-75 to DR-77, §8.1); everything else is decided here, with the reason. Words follow
`../decisions/2026-12-domains-and-vocabulary.md`.

Citations: paths are relative to the repository root, with line numbers as of commit `b1b33d6` (branch
`docs/query-language-study`, 2026-12-13). "The study" is `query-language.md`. Anything marked **(unverified)** was
not checked against code or a running database.

On acceptance (2027-01-01) the names in §0 to §9 were brought up to `main`: a selector reads `"backlinks.<key>"`
(the read side's word; `"parents.<key>"` is retired), an id is `EventId<Tag>`, a query prints with `Query.toCypher`,
and a file that moved is cited at its new path. The line numbers are still those of `b1b33d6` and have drifted.
§10 and §11 say what QL03a and QL03b built, in the names of the day, and are left as they were.

---

## 0. Summary

1. **The kit gains seven reducers and two combinators.** `exists`, `count`, `sum`, `min`, `max`, `latest`,
   `first`, `set`, each over one tag and reading a value through a **selector** (a typed string such as
   `"payload.reason"` or `"backlinks.courier"`, never a function); `.exclude(revoker, via)` on any of them; `all({…})`
   for a record; `groupBy(target, via, inner)` as a whole fold. `list` and `reduce` keep their meaning. Every
   signature in §2 was type-checked with `tsgo` and `tsc` 5.9.3 against the real `Registry.define` (§2.7).
2. **Each reducer is a join-semilattice or a commutative monoid applied once per event id** (§3), with an
   `(empty, add, combine)` triple, an `Option` where it can be empty, and a witness. `exclude` turns any reducer
   into a pair of grow-only sets keyed by event id, so it is a semilattice whatever it wraps.
3. **One SQL statement per query and store** (§4): the sources' WHERE as compiled today, one aggregate per field
   with `FILTER (WHERE tag = …)`, `exclude` as `NOT EXISTS` over the same WHERE, `groupBy` as a `CASE tag` over
   `backlink_paths`. SQLite needs 3.44 or later for ordered aggregates; Node 24's `node:sqlite` is 3.54 (checked).
4. **Kept warm, the record is a table** (§5): `latest` an LWW upsert, `count`/`sum` deltas, `exists`/`first`/`set`
   insert-once, and `exclude` two insert-once tables read as an anti-join, **not a causal delete**: the append path
   does not make a child's `occurredAt` later than its parent's, so a delete's stamp cannot be trusted to win
   (§5.4, a finding for T36a). `groupBy` keys meet T36a's creating-event rule by construction: the key's event is
   in every contributor's closure.
5. **`Model.make` warns about a `reduce`** (`QueryFoldUnanalysed`); V04 reports reducers by construction; a reducer
   fold's spec (and the revision count of each tag it reads) is hashed into the query's fingerprint while 0.1's
   fingerprints stay as they are; a fold whose logic is a function is never kept beyond one process (§6, DR-76).
6. **Every query prints as a GQL pattern** (§7): the "keep" table of the study §3.7, with `latest` and `first` as
   the only aggregates Cypher lacks. All six company queries are written out, with the reducer forms QL02 checks:
   four of six fit reducers, two stay lists, none needs `reduce`. QL02 checked them in memory (§7.4) and changed
   two triples of §3.2.
7. **Owner decisions, decided 2026-12-13** (§8.1): DR-75 drop `rows(handlers)` from the fold kinds; DR-76 strict
   fingerprints, no `foldVersion` (`list` gains a selector-record form); DR-77 reducer answers are JSON-shaped
   (`Option` as `null` on the wire, `set` a sorted array, `groupBy` a record) and carry a derived answer schema.

---

## 1. What changes in `Fold`

When the note was written `Fold.ts` had four kinds (`src/Fold.ts:17`): `exists`, `count`, `list`, `reduce`, each a `run` over the
events in `(occurredAt, id)` order, and the plan names a fifth, `rows(handlers)`, for T36a (`queries.md` §1).

| Kind | After this note | Why |
|---|---|---|
| `exists()`, `count()` | kept, unchanged in meaning; they become reducers (they gain a `spec`) | they are the tag-less forms of §2.2 |
| new: `exists(tag)` … `set(tag, sel)`, `all`, `groupBy` | kind `"reducer"`, with a `spec` (data) | §2 |
| `list(f)` | kept as a whole fold, not usable inside `all` | it is order-independent and compiles to an ordered read, but its map is a function and its warm form is a table of events, not a cell |
| `reduce(init, step)` | kept: the escape hatch, reported as unanalysed | §6.1 |
| `rows(handlers)` | **not added** (proposed DR-75) | an analysable query's table is derived from its reducers (§5); handler-written, byte-compatible tables stay declared projectors (Q08) |

The change is additive to 0.1's surface (QL03a's brief): no 0.1 query changes meaning, type or fingerprint.

---

## 2. The kit

### 2.1 Selectors

A reducer reads one value from an event through a **selector**, a string the type checks against the event:

```ts
type Selector<E> = "id" | "occurredAt" | `payload.${keyof E["payload"] & string}` | `backlinks.${keyof E["backlinks"] & string}`
```

| Selector | Value (decoded) | Encoded, as stored |
|---|---|---|
| `"id"` | the event's `EventId<Tag>` | `id` |
| `"occurredAt"` | `DateTime.Utc` | `occurred_at` |
| `"payload.<field>"` | the field's decoded type | the field of the encoded `payload` |
| `"backlinks.<key>"` | the backlink's id (`Backlinks`, `src/Event.ts`) | `backlinks ->> key` |

Decisions:

- **Strings, not functions.** A selector is data, so it compiles to SQL, prints as a pattern, and is hashed into the
  fingerprint. The study's sketch wrote `(e) => e.backlinks.holder`; a function cannot be compiled without tracing
  it, and a traced function breaks silently on the first computation inside it.
- **Top-level payload fields only** in 0.3. A nested path (`payload.address.city`) is open point O3.
- **`null` and absent values do not contribute** (DR-02's rule that a comparison with null never matches, and SQL's
  aggregates skipping `NULL`). The selected type is `NonNullable`; an unset optional backlink or an optional field
  that is absent is skipped. `count` and `exists` read no selector, so every event counts.
- Per reducer, the selector is narrowed by the value it needs: `sum` takes numeric selectors, `min`/`max` ordered
  ones (`number`, `string` including ids, `DateTime.Utc`), `set` scalar ones (`string`, `number`, `boolean`);
  `latest`/`first` take any.

### 2.2 The reducers

The kit is still `FoldKit<Ev>`, with the registry's events as a second parameter for `groupBy`'s paths
(`Query.make`, from `Model.kit(events)`, passes `Reg["events"]`, `src/Query.ts`):

```ts
interface Reducer<A, Ev> extends Fold<A, Ev> {
  readonly spec: ReducerSpec                       // data: §2.6
}

/** A reducer over one tag's events, which a revoker can exclude. */
interface Excludable<A, Ev, T extends string> extends Reducer<A, Ev> {
  readonly exclude: <const R extends TagOf<Ev>, const K extends BacklinkKeysTo<Ev, R, T>>(
    revoker: R, via: K) => Reducer<A, Ev>
}

interface FoldKit<Ev, Events> {
  // today's, unchanged in meaning
  readonly list:   <A>(f: (event: Ev) => A) => Fold<ReadonlyArray<A>, Ev>
  readonly reduce: <S>(init: S, step: (state: S, event: Ev) => S) => Fold<S, Ev>
  readonly exists: { (): Reducer<boolean, Ev>; <const T extends TagOf<Ev>>(tag: T): Excludable<boolean, Ev, T> }
  readonly count:  { (): Reducer<number, Ev>;  <const T extends TagOf<Ev>>(tag: T): Excludable<number, Ev, T> }
  // new
  readonly sum:    <const T extends TagOf<Ev>, const Sel extends SelectorWhere<OfTag<Ev, T>, number>>(
                     tag: T, select: Sel) => Excludable<number, Ev, T>
  readonly min:    <const T extends TagOf<Ev>, const Sel extends SelectorWhere<OfTag<Ev, T>, number | string | DateTime.Utc>>(
                     tag: T, select: Sel) => Excludable<Option<Selected<OfTag<Ev, T>, Sel>>, Ev, T>
  readonly max:    FoldKit<Ev, Events>["min"]
  readonly latest: <const T extends TagOf<Ev>, const Sel extends Selector<OfTag<Ev, T>>>(
                     tag: T, select: Sel) => Excludable<Option<Selected<OfTag<Ev, T>, Sel>>, Ev, T>
  readonly first:  FoldKit<Ev, Events>["latest"]
  readonly set:    <const T extends TagOf<Ev>, const Sel extends SelectorWhere<OfTag<Ev, T>, string | number | boolean>>(
                     tag: T, select: Sel) => Excludable<ReadonlyArray<Selected<OfTag<Ev, T>, Sel>>, Ev, T>
  readonly all:    <const R extends Readonly<Record<string, Reducer<any, Ev>>>>(
                     fields: R) => Reducer<{ readonly [K in keyof R]: AnswerOfReducer<R[K]> }, Ev>
  readonly groupBy: <const Target extends keyof Events & string,
                     const Via extends { readonly [T in TagOf<Ev>]?: PathsTo<Events, T, Target> },
                     const R extends Reducer<any, Ev> | Readonly<Record<string, Reducer<any, Ev>>>>(
                     target: Target, via: Via, inner: R
                   ) => Fold<Readonly<Record<EventId<Target>, AnswerOfInner<R>>>, Ev>
}
```

`TagOf<Ev>` is the union of the sources' tags, `OfTag<Ev, T>` the events of one of them, `Selected<E, Sel>` the
`NonNullable` value of §2.1, and `BacklinkKeysTo<Ev, R, T>` the backlink keys of `R` that can name an event of `T`.
`PathsTo` is the role-path type `tracesTo` already uses (`src/Filter.ts:63-87`, depth 6).

| Reducer | Answer | Empty |
|---|---|---|
| `exists()` / `exists(T)` | `boolean`: some event (of `T`) is folded | `false` |
| `count()` / `count(T)` | `number`: how many | `0` |
| `sum(T, sel)` | `number`: the sum of the selected integers | `0` |
| `min(T, sel)` / `max(T, sel)` | `Option<A>`: the least / greatest value | `Option.none()` |
| `latest(T, sel)` / `first(T, sel)` | `Option<A>`: the value of the event with the greatest / least `(occurredAt, id)` | `Option.none()` |
| `set(T, sel)` | `ReadonlyArray<A>`: the distinct values, sorted (§3.3) | `[]` |
| `r.exclude(R, K)` | `r`'s answer over the events of `T` that no event of `R` backlinks through `K` | `r`'s empty |
| `all({ a: r1, … })` | `{ a: A1, … }` | each field's empty |
| `groupBy(Target, via, inner)` | a record from the key's id to `inner`'s answer | `{}` |

Decisions on the shapes:

- **A tag on every reducer but `exists()` and `count()`.** A reducer folds the events of one tag of the sources;
  `T` must be one of them (a tag the sources do not select is a type error), so the in-memory, SQL and warm forms
  see the same events. A tag-less `exists()`/`count()` folds every event, as today.
- **`exclude` is one hop and its revoker is in the sources.** `R` is a tag the sources select and `K` a backlink of
  `R` that names `T` (the "keep" table's one edge from a child to the selected node, study §3.7). The revoker
  being a source is what makes the reference engine able to answer it from the sources alone, and the SQL repeat
  the sources' WHERE for it (§4.3).
- **`all` nests; `groupBy` does not.** `groupBy` returns a `Fold`, not a `Reducer`, so it cannot sit in `all` or in
  another `groupBy`: one statement has one `GROUP BY`. Nested groups are the declared-depth chain of A16 and wait
  for evidence.
- **`groupBy` names a path per tag.** Different tags reach the key by different paths (`CaseOpened` by
  `about.assignment.package`, `CaseResolved` by `case.about.assignment.package`). A tag with no path does not
  contribute to any group (a revoker needs none: `exclude` joins on the candidate's id; in memory its event is
  then kept outside the groups and read into every group, §3.2, changed by QL02). An inner reducer naming a
  tag without a path, or a tag-less one while some source tag has none, is refused by `Model.make`
  (`ReducerPathMissing`, §6.1); the type allows the omission because requiring it would cost a mapped type over
  the inner record per query.
- **`sum` is over integers.** Floating-point addition is not associative, so a sum of non-integers depends on the
  order of addition and is not a monoid. A selected value or a running total that is not a safe integer fails the
  answer (`Reducers.ValueNotInteger`, a defect: the schema let a non-integer through), on every store alike.
- **Answers are JSON-shaped.** `set` is a sorted array and `groupBy` a record, not a `ReadonlySet` and a
  `ReadonlyMap` as the study sketched, because an answer crosses the wire as JSON (`packages/api/src/Rpc.ts`: a
  query whose fold is data carries its answer's schema, which encodes the value; any other answer travels as it
  is, so over HTTP it must be a JSON value). `Option` is kept in the type (Acadia's `Maybe`, study C9) and gets a
  wire form through the derived answer schema (§4.6). Proposed DR-77, because it fixes public answer types.

### 2.3 Records

`all` is the applicative product (Acadia's `Reducer.map2…`): fields fold independently over the same events and
the answer is the record of their answers. A field may itself be `all`. The field names are the answer's keys,
the warm table's column names (§5.1) and the printed `RETURN`'s aliases (§7).

### 2.4 `groupBy`

The key of an event is the id at the end of its tag's path in its `backlink_paths`, the same stored form the role
path leaves already read (`src/FilterMatch.ts:345-362`). A path that crosses a union backlink takes whichever
member the event names (`backlinkPathEntry`, `src/AppendChecks.ts:56-65`). Each event belongs to at most one group:
a role path names exactly one ancestor. A key is in the answer when at least one source event of a tag with a path
maps to it; within it, a reducer with no event of its own is empty (`count` 0, `latest` none).

The reference engine needs each event's `backlink_paths`, which `StoredEvent` does not carry (`src/Event.ts:59-71`).
QL03a reads them with the sources through an internal read option; the stores hold them (Postgres column, SQLite
layout 4, the memory store's node, `src/EventStoreMemory.ts:100`). The memory store writes `{}` for some events
(`src/EventStoreMemory.ts:738`); for those, QL03a walks each event's backlinks through `getById` instead (open point O11).

### 2.5 `exclude`

`latest("DeviceIssued", "backlinks.holder").exclude("DeviceReturned", "issue")` reads: the holder of the latest issue
that no return backlinks. A candidate is excluded by **any** event of `R` in the sources whose `backlinks[K]` is the
candidate's id; one revoker is enough and a second changes nothing. Excluding is by identity, never by time: a
revoker excludes its candidate whatever either event's `occurredAt` says (§5.4 says why that matters).

### 2.6 The spec

Every reducer carries its description as data; the engines, the printer, the fingerprint and `Model.make` read
only this:

```ts
type ReducerSpec =
  | { readonly _tag: "Exists" | "Count"; readonly tag?: string; readonly exclude?: Exclusion }
  | { readonly _tag: "Sum" | "Min" | "Max" | "Latest" | "First" | "Set"
      readonly tag: string; readonly select: string; readonly exclude?: Exclusion }
  | { readonly _tag: "All"; readonly fields: Readonly<Record<string, ReducerSpec>> }
  | { readonly _tag: "GroupBy"; readonly target: string; readonly via: Readonly<Record<string, string>>
      readonly inner: ReducerSpec }
interface Exclusion { readonly revoker: string; readonly via: string }
```

`Fold` gains an optional `spec` and the kind `"reducer"`; `exists()` and `count()` keep their kinds and gain a spec
(`{ _tag: "Exists" }`, `{ _tag: "Count" }`). `FoldKind` becomes `"exists" | "count" | "list" | "reduce" | "reducer"`.

### 2.7 What was type-checked

A throwaway sketch (not in the repository) declared the kit above as types, copied the company registry from
`examples/company/src/Company.ts:27-78` into `Registry.define` imported from `packages/causalog/src`, and
declared a `make` whose `fold` slot is `Query.make`'s (`src/Query.ts:266-268`: `sources` returns `F`, the kit is
typed by `SourceEvent<Reg, F>`) with the registry's events added. It checked, with exact-type assertions:

- `all({ assignments: count(), courier: latest("PackageAssigned", "backlinks.courier") })` answers
  `{ assignments: number; courier: Option<EventId<"CourierOnboarded">> }`;
- `set("CaseOpened", "id").exclude("CaseResolved", "case")` answers `ReadonlyArray<EventId<"CaseOpened">>`;
- `groupBy("PackageRegistered", { CaseOpened: "about.assignment.package", CaseResolved:
  "case.about.assignment.package" }, { open: count("CaseOpened").exclude("CaseResolved", "case"), lastReason:
  latest("CaseOpened", "payload.reason"), resolved: exists("CaseResolved") })` answers a record from
  `EventId<"PackageRegistered">` to `{ open: number; lastReason: Option<"LATE" | "DAMAGED" | "LOST">;
  resolved: boolean }`;
- `sum("ShiftStarted", "payload.everySeconds")`, `max(…, "payload.day")`, `max(…, "occurredAt")` type as
  `number`, `Option<string>`, `Option<DateTime.Utc>`; today's `exists()` and `reduce(0, …)` still type as before;

and that six definitions are refused, each for the intended reason (read from the errors with the directives
removed): `sum` over a string field; a reducer over a tag the sources do not select; `exclude` by a revoker with no
backlink to the candidate's tag; a `groupBy` path that does not end at the key's tag; `groupBy` inside `all`;
`reduce` inside `all`. Both `tsgo` (`@typescript/native-preview` 7.0.0-dev.20260707.2) and `tsc` 5.9.3 report no
error. The sketch's queries added about 19,000 instantiations over the registry and kit alone (374,227 against
355,074 under `tsgo`), about 1,600 per definition; this is indicative only, and QL04 measures it properly.

---

## 3. Laws, triples and witnesses

### 3.1 The laws

Write `S` for the set of source events up to a frontier. A reducer's answer is a function of `S`, not of an order
of it. Two kinds:

- **Join-semilattice** (`exists`, `min`, `max`, `latest`, `first`, `set`, and anything under `exclude` or
  `groupBy` of them): the state of `S ∪ S′` is `combine(state(S), state(S′))`, with `combine` associative,
  commutative and idempotent. So overlapping inputs, duplicate deliveries and replica merges are harmless.
- **Commutative monoid applied once per event id** (`count`, `sum`): `combine` is associative and commutative but
  not idempotent, so it is valid only for **disjoint** event sets. Exactly-once is the engine's duty, by event id:
  the reference engine reads a set; a warm table applies a `delta` once per event and key
  (`packages/projection/src/Intent.ts`); a fold cache (Q06) keeps the same applied log.

`exclude` wraps any of them into a semilattice (§3.2), and `all` and `groupBy` preserve the law of what they hold
(product and pointwise). In both kinds `state(S ∪ {e}) = add(state(S), e)` in any order, which is what V04's
"by construction" means (§6.2) and what makes the warm form correct under late offline events and merges.

### 3.2 The in-memory triples

Each reducer is `{ empty, add, combine, answer }` over a state. `stamp(e)` is `(occurredAt, id)`, ordered as
`byOccurredAtThenId` (`src/Fold.ts:72-78`). The reference engine (`Queries.run`) folds `add` over the sources in
any order and returns `answer`; QL03a's property tests check the laws above on each triple.

| Reducer | State | `empty` | `add(s, e)` (events of `T` only) | `combine(a, b)` | `answer(s)` |
|---|---|---|---|---|---|
| `exists` | `Option<Stamp>` | none | the lesser of `s` and `stamp(e)` | the lesser | `isSome` |
| `count` | `{ n, ids }` | `{ 0, [] }` | `n + 1`, `e`'s stamp appended to `ids` | both added (disjoint) | `n` |
| `sum` | `{ n, ids }` | `{ 0, [] }` | `n + v`, checked safe integer, stamp appended | both added (disjoint) | `n` |
| `min` / `max` | `Option<{ v, stamp }>` | none | the lesser / greater by `(v, stamp)` | the lesser / greater | `v` |
| `latest` / `first` | `Option<{ v, stamp }>` | none | the greater / lesser by `stamp` | the greater / lesser | `v` |
| `set` | `Map<enc(v), { v, stamp }>` | empty | keep the lesser stamp per value | union, lesser stamp per value | the values, sorted (§3.3) |
| `r.exclude(R, K)` | `{ cands: Map<id, e>, revoked: Map<id, revokerId> }` | both empty | `e` of `T`: `cands.set(e.id, e)`; `e` of `R`: `revoked.set(e.backlinks[K], …)` keeping the lesser revoker stamp | union of each map | `r.answer` of `r.add` folded over `cands` not in `revoked` |
| `all` | a record of states | each `empty` | each field's `add` | fieldwise | fieldwise |
| `groupBy` | `{ groups: Map<key, inner state>, unkeyed: inner state }` | empty, `inner.empty` | `inner.add` on `e`'s key's state; a tag with no path: `inner.add` on `unkeyed`; a path that does not resolve (an optional backlink absent): unchanged | pointwise, `inner.combine`; `unkeyed` combined | a record, keys inserted in code-point order, each `inner.answer(inner.combine(group, unkeyed))` |

Changed by QL02, two rows:

- **`count` and `sum` carry their contributors.** A bare `number` cannot give the witness of §3.4 ("every
  contributor"), so the state is the total and the contributors' stamps; `combine` adds the totals and concatenates
  the stamps, still valid on disjoint sets only. The total alone is still the monoid of §3.1 and is all the SQL and
  the warm table need (§4, §5); the stamps are what `explain` reads.
- **`groupBy` keeps the events of a tag with no path.** With "no key: unchanged", a revoker with no path (which
  §2.2 allows) never reached its candidate's group, and an excluded candidate stayed in the answer: the spike's
  property test found it. Since `Model.make` refuses an inner reducer over a tag without a path (§6.1), such events
  can only be revokers, contribute nothing else, and are folded once into `unkeyed`, which every group reads. The
  SQL of §4.3 already had it right (the subquery reads the table, not the outer rows).

Events whose selected value is `null` or absent leave the state unchanged (§2.1). `exclude`'s state stores
candidates, so its memory grows with them: that is its price, and the reason it is a semilattice even around
`count` (two grow-only maps keyed by id). Ties in `min`/`max` go to the lesser / greater stamp, so the witness is
deterministic.

### 3.3 Orders of values

Three stores must pick the same `min`, `max` and set order, so the order is fixed here:

- **numbers** numerically; **`DateTime.Utc`** by epoch milliseconds; **booleans** `false < true`;
- **strings, ids included, by Unicode code point**, not by JavaScript's `<` (UTF-16 code units). The two differ for
  characters above U+FFFF against those in U+E000–U+FFFF: `"｡" < "\u{1F600}"` is false in JavaScript and true
  in SQLite (checked: `node:sqlite` 3.54, default `BINARY` collation). Postgres compares under the column's
  collation, so its statements say `COLLATE "C"`, which is code-point order for UTF-8 (**unverified** for every
  locale build; QL03a's agreement test covers it). The in-memory engine uses a code-point comparator. Event ids are
  ASCII, so `byOccurredAtThenId` is unaffected.

### 3.4 Witnesses

`Queries.explain(q, params, options?)` (QL03b) answers with the value and a witness per field, the study's "the
`holder` came from issue `e17`, and `e21` revoked `e12`":

```ts
type Witness =
  | { readonly _tag: "None" }                                            // an empty Option, false, 0
  | { readonly _tag: "Event"; readonly id: string }                      // exists (the first), min, max, latest, first
  | { readonly _tag: "Events"; readonly ids: ReadonlyArray<string> }    // count, sum: every contributor, in stamp order
  | { readonly _tag: "Elements"; readonly elements: ReadonlyArray<{ readonly value: unknown; readonly id: string }> } // set: the first event per value
  | { readonly _tag: "Excluded"; readonly kept: Witness
      readonly excluded: ReadonlyArray<{ readonly id: string; readonly by: string }> }  // the first revoker of each
  | { readonly _tag: "Fields"; readonly fields: Readonly<Record<string, Witness>> }
  | { readonly _tag: "Groups"; readonly groups: Readonly<Record<string, Witness>> }
  | { readonly _tag: "Folded"; readonly ids: ReadonlyArray<string> }    // list, reduce: everything folded
```

The witness is a by-product of the triples' states (each keeps the stamp, and so the id, it chose). The SQL
statement of §4 computes answers only; `explain` runs the reference engine within the query's bound, or reads the
warm table's `__by` columns (§5.1).

---

## 4. SQL

### 4.1 The statement

One statement per query run, over the events table, at the run's frontier (`Queries.run` reads `upTo: frontier`,
`src/Queries.ts:391-395`; the sequence bound is the position's, as today):

```sql
SELECT [<key> AS k,] <aggregate₁> AS "<field₁>", …
FROM <table> e
WHERE <compileFilter(sources, { to: upTo })> [AND <key> IS NOT NULL]
[GROUP BY k]
```

`compileFilter` is the store's filter compiler unchanged (Postgres `packages/postgres/src/FilterSql.ts:159-167`,
SQLite `packages/sqlite/src/FilterSql.ts:178-189`), so the lineage probe and the role-path
containment are the indexes they already use. Without `groupBy` there is no `GROUP BY`, and an empty source set
still returns one row of aggregates, which the empties of §2.2 read from (`COALESCE` where SQL gives `NULL`).
The statement is assembled from the spec at run time with the stores' own fragments, as the study §3.3 recommends;
effect-qb is not needed for it.

Writing `enc(sel)` for the encoded value and `ord(sel)` for its sort expression:

| Selector | Postgres `enc` | Postgres `ord` | SQLite `enc` and `ord` |
|---|---|---|---|
| `id` | `e.id` | `e.id COLLATE "C"` | `e.id` |
| `occurredAt` | `e.occurred_at` | `e.occurred_at` | `e.occurred_at` (fixed-width ISO text, `FilterSql.ts:121-134`) |
| `payload.f`, number | `NULLIF(e.payload -> 'f', 'null'::jsonb)` | `(e.payload ->> 'f')::numeric` | `json_extract(e.payload, '$."f"')` |
| `payload.f`, string | as above | `(e.payload ->> 'f') COLLATE "C"` | as above |
| `backlinks.k` | `e.backlinks ->> 'k'` | `(e.backlinks ->> 'k') COLLATE "C"` | `json_extract(e.backlinks, '$."k"')` |

Whether a payload field is a number or a string comes from the field type map both compilers already introspect
per tag (`typeMapOf`, Postgres `FilterSql.ts:95-102`). `NULLIF(…, 'null'::jsonb)` makes a JSON `null` a SQL `NULL`;
SQLite's `json_extract` already does. Field keys are literal SQL in Postgres, as `literalKeys` does for payload
predicates, and bound parameters in SQLite.

### 4.2 Per reducer

`F` is `FILTER (WHERE e.tag = $T AND enc IS NOT NULL [AND <exclude>])`, the tag test omitted for tag-less forms.
SQLite has `FILTER` on aggregates since 3.30 and `ORDER BY` inside an aggregate since 3.44; the store requires
3.44 (open point O6).

| Reducer | Postgres | SQLite |
|---|---|---|
| `exists` | `count(*) F > 0` | `count(*) F > 0` |
| `count` | `count(*) F` | `count(*) F` |
| `sum` | `COALESCE(sum((e.payload ->> 'f')::bigint) F, 0)` | `COALESCE(sum(enc) F, 0)` |
| `min` | `(array_agg(enc ORDER BY ord, e.occurred_at, e.id COLLATE "C") F)[1]` | `json_group_array(enc ORDER BY ord, e.occurred_at, e.id) F -> '$[0]'` |
| `max` | as `min` with every key `DESC` | as `min` with every key `DESC` |
| `latest` | `(array_agg(enc ORDER BY e.occurred_at DESC, e.id COLLATE "C" DESC) F)[1]` | `json_group_array(enc ORDER BY e.occurred_at DESC, e.id DESC) F -> '$[0]'` |
| `first` | as `latest`, ascending | as `latest`, ascending |
| `set` | `COALESCE(jsonb_agg(DISTINCT enc) F, '[]')` | `json_group_array(DISTINCT enc) F` |
| `all` | one column per field, in the same `SELECT` | same |

`sum`'s `::bigint` cast fails on a non-integer, which is the refusal of §2.2, not a silent rounding; SQLite's `sum`
returns a real when one is present and the TypeScript check refuses it. `set`'s values are sorted after decoding,
by §3.3, so no SQL collation is involved. Checked on `node:sqlite` 3.54: `json_group_array(x ORDER BY x DESC)
FILTER (WHERE x > 1) ->> 0` and `count(*) FILTER (…)` run as written. The Postgres forms are **unverified** against
a running database here (no Postgres in this session); QL03a's conformance suite is the check. `array_agg(…)[1]`
holds a group's values in memory; if `EXPLAIN` on the company benchmark shows it costly, QL03a may use
`DISTINCT ON` or a `LATERAL … LIMIT 1` per field instead (open point O5).

### 4.3 `exclude`

The `<exclude>` term of `F`:

```sql
-- Postgres
NOT EXISTS (SELECT 1 FROM <table> r
            WHERE r.tag = $R AND r.backlinks ->> $K = e.id
              AND <compileFilter(sources, { to: upTo })>)
-- SQLite
NOT EXISTS (SELECT 1 FROM <table> r
            WHERE r.tag = ? AND json_extract(r.backlinks, ?) = e.id
              AND <compileFilter(sources, { to: upTo })>)
```

The sources' WHERE is repeated for the revoker so that SQL excludes exactly what the reference engine excludes
(a revoker outside the sources or past the frontier does not count). The compiled WHERE names columns unqualified,
and inside the subquery they resolve to `r`, the innermost table, so the compiler needs no alias option. The
revoker's own leaf usually anchors on a parameter (CasesAboutScan's `CaseResolved` traces to the scan), so its
lineage probe is a literal and indexed, and the `backlinks` equality is a recheck. A revoker leaf with no literal
anchor makes the probe correlated; Postgres can use the `(tag, ancestor)` GIN index in a parameterised scan
(**unverified**; open point O5).

### 4.4 `groupBy`'s key

```sql
-- Postgres
CASE e.tag WHEN 'CaseOpened'   THEN e.backlink_paths #>> '{about,assignment,package,_id}'
           WHEN 'CaseResolved' THEN e.backlink_paths #>> '{case,about,assignment,package,_id}' END
-- SQLite
CASE e.tag WHEN ? THEN json_extract(e.backlink_paths, ?) … END
```

A path through a union backlink has one stored form per member (`[Tag]` steps), so its arm is a `COALESCE` of
them. SQLite's paths come from `rolePathJsonPaths` (`packages/sqlite/src/FilterSql.ts:76-96`);
Postgres gains the sibling that returns `#>>` key arrays beside `rolePathShapes` (`FilterSql.ts:62-84`). Source
events of a tag with no path have a `NULL` key and are left out by `<key> IS NOT NULL` (a revoker is still seen by
§4.3's subquery, which reads the table, not the outer rows).

### 4.5 Decoding

Each column comes back encoded: a count or a boolean as is; a selected value as JSON (Postgres `jsonb` or text,
SQLite JSON text), decoded with the selected field's schema (the payload schema's field, `EventIdString` with the
tag's brand for ids and backlinks, `DateTime.Utc` from ISO text for `occurredAt`). A group key decodes as the
target's id brand. A row that fails to decode fails the answer as an undecodable row does today (T24's report).

### 4.6 The answer's schema

Because every selected value has a schema, a reducer fold has a **derived answer schema**: `Option<A>` as
`OptionFromNullOr` of `A`'s codec, `set` as an array, `groupBy` as a record keyed by the target's id, `all` as a
struct. QL03a attaches it to the query (`Query.answer`, absent for `list` and `reduce`), and the Api encodes the
answer with it when present, so an `Option` reaches HTTP as `A | null` and the OpenAPI document and MCP tool get an
answer type for free (proposed DR-77).

---

## 5. Kept warm: the intents

QL03b keeps a reducer fold warm as a table written by the intent algebra (`packages/projection/src/Intent.ts`), maintained by
the projector runtime; the in-memory fold cache (Q06) holds the same states (§3.2) keyed the same way. This section
is what T36a reads.

### 5.1 Tables

- **One table per query fold**, named from the query's name and fingerprint (§6.3), so a changed fold is a new
  table and a replay.
- **One row per key.** The key is the `groupBy` key, and for a parameterised query the parameter values its sources
  are anchored on (§5.3). An ungrouped, parameter-free query has one row, key `{}`.
- **Columns per reducer field**, named by the field path (`open`, `lastReason`): the value, and for one-event
  reducers its stamp (`<field>__at`, `<field>__ev`) and witness (`<field>__by`).
- **Child tables** for `set` (one row per key and value) and for `exclude` (candidates and revocations, §5.4).

### 5.2 Per reducer

`k` is the row key, `e` the event, `empties` the row of every field's empty value.

| Reducer | Intent(s) per event of `T` | Combine rule it relies on (`packages/projection/src/Combine.ts`) |
|---|---|---|
| `exists` | `upsert(t, k, { f: true, f__by: e.id }, stamp(e), { group: "f", wins: "earliest", insert: empties })` | per group, the winning stamp |
| `count` | `insert(t, k, empties, stamp(e))` and `delta(t, k, { f: 1 }, e.id)` | delta once per event and key |
| `sum` | `insert(…)` and `delta(t, k, { f: v }, e.id)` | as `count` |
| `latest` | `upsert(t, k, { f: enc, f__by: e.id }, stamp(e), { group: "f", insert: empties })` | LWW per group |
| `first` | as `latest` with `wins: "earliest"` | earliest per group |
| `min` / `max` | as `first` / `latest` with `rank: [v]` | `(rank, stamp)` least / greatest per group |
| `set` | `upsert(t__f, { …k, v }, { by: e.id }, stamp(e), { group: "by", wins: "earliest", insert: {} })` | insert-once per element, earliest witness |
| `exclude` | §5.4 | insert-once only |
| `all` | each field's intents, on the same row | groups own disjoint columns |
| `groupBy` | the inner intents with `k` the event's key; none when the event has no key, except an `exclude`'s revocation, which is keyed by its candidate (§5.4) and written whatever the revoker's key (changed by QL02, as §3.2) | — |

Every intent on the main row carries the same insert part (`k` and `empties`), so whichever creates the row, the
row is the same: T36a's "insert-only columns resolve by minimum stamp" (plan, T36a) is then trivially independent
of arrival order.

### 5.3 Keys and the creating-event rule

T36a's rule: a fold is by construction only if every non-creating intent's event has the creating event in its
closure (plan, T36a, review round 1). For a reducer table:

- **A `groupBy` key meets it by construction.** The key is the id at the end of a role path, so the key's event is
  an ancestor of every event that writes the row. Declare it the row's creating event; the registry check holds
  without looking at the handlers, because there are none. The key's event need not be in the sources: the row is
  created by its first contributor's insert part (§5.2), which carries nothing the key's event would have written.
- **A parameterised query is a `groupBy` over its anchors.** Kept warm, a query whose sources trace to parameters
  (`tracesTo(pkg, { via })` in every leaf, or `.only(pkg)` on the anchor's own tag) is materialised once for all
  parameter values, keyed by the anchors: the leaf's `via` is the path, `.only` is the event's own id. `run(q,
  params)` then reads the row `params` names. The same closure argument applies.
- **Not warmable**, answered by the SQL of §4 only (Q07 reports it when a policy asks for warmth): a leaf anchored
  by `anyRole` (the key would be every ancestor of the tag in the closure, and `flat_ids` does not record their
  tags), and a parameter used other than as an anchor (in a payload predicate or a window). Open point O9.

### 5.4 `exclude`: two insert-once tables, not a causal delete

The study mapped `exclude` to a causal `delete` (§3.3 there). Kept warm that way, a revoker deletes its candidate's
row, and the combine rule orders a delete against an upsert of the same key by stamp (`packages/projection/src/Combine.ts`). That is
correct only if a revoker's stamp exceeds its candidate's, which `Intent.ts` assumed when the note was written: "the deleting event backlinks
the row's creation, so its stamp is greater than the creation's" (`src/projector/Intent.ts:103-106` of `b1b33d6`;
the file is now `packages/projection/src/Intent.ts`, where a delete is a stamped tombstone that hides the writes at
or below its stamp, so a revoker dated before its candidate would still not win). **Nothing
enforces it**: `occurredAt` is the writer's claim (`src/Event.ts:66`), and neither the append checks nor the event
id spec require a child's `occurredAt` to be at or after its parents' (searched `src/AppendChecks.ts`,
`src/AppendPlan.ts`, `docs/spec/event-id.md`, `docs/decisions/2026-12-contract-rules.md`). A courier's phone with a
slow clock can resolve a case "before" it was opened. (Confirmed by QL02: the memory store takes generated
histories in which a child claims an `occurredAt` before its parent's, 438 of its 2,000.)

So `exclude` is kept warm as two grow-only tables, the same shape as the relation index's `relation_edges` and
`relation_revocations` (`authorization.md` §5.3):

- `t__f__cands(cand PRIMARY KEY, k, v, at, ev)`: `insert` by each event of `T`, with its key and its contribution;
- `t__f__revoked(cand PRIMARY KEY, by)`: `insert` by each event of `R`, keyed by `backlinks[K]`, earliest revoker;
- the field's answer is read as the inner aggregate of §4.2 over `t__f__cands` anti-joined with `t__f__revoked`,
  grouped by `k`, at read time.

Both are insert-once by event id, so arrival order and stamps do not matter, and the warm state is exactly the
in-memory state of §3.2. The cost is that an excluded field is aggregated at read over its candidates rather than
read from one cell. (Contract rule 1 does make a revoker arrive after its candidate on one store, but a revoker's
stamp still need not be greater, and a batch is combined by stamp.)

### 5.5 What T36a is asked for

| Need | For | Fallback if T36a declines |
|---|---|---|
| **`wins: "earliest"`** on an upsert group: the least stamp wins, as LWW's greatest does | `exists`, `first`, `set`'s witness | per-event candidate rows read with an aggregate, as `exclude` |
| **`rank`**: a tuple of scalars compared before the stamp within a group | `min`, `max` | as above |
| A key's insert part applied **before its deltas** in a combined batch (today a delta on a missing row is unspecified) | `count`, `sum` | T36a's shadow row created by a delta |
| The premise of §5.4 recorded: a delete's stamp need not exceed what it deletes | every causal `del` user, B12 | — |

`min` of stamps is a semilattice as much as `max`, and `(rank, stamp)` is a total order, so neither need changes
the algebra's laws. They are T36a's to accept (open point O1), not the owner's.

---

## 6. `Model.make`, V04 and fingerprints

### 6.1 `Model.make`

- **Warning `QueryFoldUnanalysed`** on every query whose fold is a `reduce`: "query "X" folds with reduce: it is
  answered by the reference engine only, with no SQL, no incremental state and no witness per field". It joins
  `ModelWarning` (`src/Model.ts:205-233`), sorted with the others, never thrown: `reduce` is a legitimate escape,
  as `Permission.custom` is. `list` is not warned about: it compiles to the ordered read and maps in process.
- **Problem `ReducerPathMissing`**: a `groupBy` whose inner reducers name a tag without a path (§2.2).
- **Problem `ReducerOverPersonalField`**, when personal fields land (0.4): `sum`, `min`, `max` and `set` over a
  personal field are refused, because their SQL would read ciphertext; `latest` and `first` return the opaque
  `Personal<A>` the in-memory fold sees (`queries.md` §1). Open point O8.

### 6.2 V04

`OrderIndependence.byConstruction` (`packages/testing/src/laws/OrderIndependence.ts:479-480`)
gains `"reducer"`; `orderIndependent` reports a reducer fold as "reducer fold, order-independent by construction
(not run)", as it does `exists`, `count` and `list` (`:536-543`). The claim rests on the laws of §3.1, which are
tested once for the library rather than per query: QL03a's fast-check properties check each triple's `add`
commutation, `combine`'s associativity and commutativity (and idempotence for semilattices) on generated events,
and the conformance suite checks memory, Postgres and SQLite agree per reducer. A `groupBy` key is also a free
footprint (V04's `footprint` option, `:66-72`): two events with different keys commute.

### 6.3 Fingerprints

Today a query's fingerprint hashes its name, its parameters' schema and its sources' shape, and "the fold is a
function and is not hashed" (`src/Deployment.ts:164-182`). `queries.md` §10 asked for "its fold's declared
version" too. The rule, as DR-76 decided it (strict: `query-decisions-explained.md` §2; this replaces the
`foldVersion` this section first proposed):

- **A fold whose logic is data is hashed as its spec**: a reducer's spec, or a `list` written as a record of
  selectors (`f.list({ at: "payload.at", by: "backlinks.holder" })`, spec `{ _tag: "List", fields }`). The
  description gains `fold: spec` (canonical JSON, as the rest). Changing a selector, a tag, a field name or an
  exclusion changes the fingerprint, so under a materialisation policy it is a replay.
- **With it, each read tag's revision count** (`revisions: { <tag>: n }`, over the tags the sources select): a
  new `revisePayload` upcast changes what the fold reads without changing the query. Revisions are append-only:
  `EventRegistry.revisePayload` only appends, and nothing in `Registry` can edit a revision in place (checked by
  QL03a); editing an upcast function in the source is a code change no registry can see, the remaining hole.
- **0.1's folds are described as today** (no `fold` entry for `exists()`, `count()`, `list(f)`, `reduce`), so no
  0.1 fingerprint changes, as the AE03 rename was kept from changing them (`src/Deployment.ts:147`). The
  description keeps its version, 2: no existing description changes, only new folds gain entries.
- **No `foldVersion`.** A fold whose logic is a function (`list(f)`, `reduce`) is never kept beyond one process:
  its fold-cache key carries a process-local number (Q06), and no materialisation policy may keep it (Q07). To keep
  a timeline, write `list` of selectors or move to reducers.

---

## 7. The printed form (QL07)

`Query.toCypher(q)` prints a query as Cypher/GQL text from its sources (data) and its fold's spec, using only the
"keep" table of the study §3.7. Labels are tags, node properties are payload fields, edges are backlinks labelled
by role key and pointing to the ancestor, parameters are `$name`.

### 7.1 Rules

| Definition | Printed |
|---|---|
| a leaf `Filter.tag(T)` | `MATCH (e:T)` |
| `.tracesTo(p, { via: "a.b" })` to tag `X` | `(e)-[:a]->(:A)-[:b]->(:X {id: $p})`, intermediate nodes labelled by their tag (`:A\|B` across a union) |
| `.tracesTo(p, { anyRole: "X" })` | `(e)-[*]->(:X {id: $p})` |
| several `tracesTo` on one leaf | one comma pattern sharing `e` |
| `.only(p)` | `(e:T {id: $p})` |
| `.where({ f: v })` | `(e:T {f: v})` |
| a JSONLogic `payload` predicate | `WHERE` with the same operators (`==` as `=`, `in` as `IN`, `!` as `NOT`) |
| an `occurredAt` window | `WHERE e.occurredAt >= $from AND e.occurredAt < $to` |
| `Filter.or(l₁, …)` | `CALL { <l₁> RETURN e UNION <l₂> RETURN e … }` |
| `Filter.and(l₁, l₂)` | the legs of both on one `e` |
| `list(f)` | `RETURN e ORDER BY e.occurredAt, e.id` and the comment `// list: each e mapped in TypeScript` |
| `reduce(init, step)` | `WITH e ORDER BY e.occurredAt, e.id RETURN reduce(s = init, x IN collect(e) \| step(s, x))` and `// reduce: opaque` |
| `exists()` / `count()` | `count(e) > 0` / `count(e)` |
| a reducer over `T` with selector `x` | `agg(CASE WHEN e:T THEN x END)`, `agg` being `count`, `sum`, `min`, `max`, `latest`, `first`, or `collect(DISTINCT …)` for `set`; `exists(T)` is `count(…) > 0` |
| selector `id`, `occurredAt`, `payload.f` | `e.id`, `e.occurredAt`, `e.f` |
| selector `backlinks.k` | `k.id`, with the leg `(e)-[:k]->(k)` in the `MATCH` (one tag), or `OPTIONAL MATCH (e)-[:k]->(k)` after the `CALL` (several) |
| `.exclude(R, K)` | `AND NOT EXISTS { (:R)-[:K]->(e) }` inside the `CASE`, with `r`'s leaf conditions in the braces when its leaf is not implied by the edge and the candidate's leaf |
| `all({ a: r₁, … })` | `RETURN r₁ AS a, …` |
| `groupBy(X, via, inner)` | the key leg per tag ending at `(k:X)`, `RETURN k.id AS key, <inner>` (Cypher groups by the non-aggregated column) |

A name that is a Cypher keyword is quoted with backticks (`$` followed by `` `case` ``). `latest` and `first` are
the two aggregates Cypher does not have; the printout defines them in a one-line legend ("`latest(x)`: `x` of the row
with the greatest `(e.occurredAt, e.id)`"), as a user-defined aggregate would be (open point O7). `OPTIONAL MATCH` is
in the study's "drop" table for authoring; in the printout it appears only where it means exactly an `Option`
reducer.

### 7.2 The company queries as written since QL03a

`examples/company/src/Company.ts:124-226`: four folds are reducers (§7.3), the two timelines lists. This is the
text `Query.toCypher` prints, character for character: `examples/company/test/describe.test.ts` reads each block
below and compares. A long `UNION` leg stays on one line (QL07 changed this note: its first draft wrapped the
longest legs by hand, which a printer does not do). QL03a changed the four reducer blocks: before it, every fold
here was a `list` or an `exists` and printed as `RETURN e ORDER BY …`.

**CurrentAssignment** (`:124-136`)

```cypher
MATCH (e:PackageAssigned)-[:package]->(:PackageRegistered {id: $pkg}), (e)-[:courier]->(courier)
RETURN count(e) AS assignments, latest(e.id) AS assignment, latest(courier.id) AS courier
// latest(x), first(x): x of the row with the greatest, least (e.occurredAt, e.id)
```

**Scans** (`:138-146`)

```cypher
MATCH (e:PackageScanned)-[:assignment]->(:PackageAssigned)-[:package]->(:PackageRegistered {id: $pkg})
RETURN e ORDER BY e.occurredAt, e.id   // list: each e mapped in TypeScript
```

**PackageTimeline** (`:156-191`)

```cypher
CALL {
  MATCH (e:PackageRegistered {id: $pkg}) RETURN e
  UNION MATCH (e:PackageAssigned)-[:package]->(:PackageRegistered {id: $pkg}) RETURN e
  UNION MATCH (e:PackageScanned)-[:assignment]->(:PackageAssigned)-[:package]->(:PackageRegistered {id: $pkg}) RETURN e
  UNION MATCH (e:CaseOpened)-[:about]->(:PackageScanned)-[:assignment]->(:PackageAssigned)-[:package]->(:PackageRegistered {id: $pkg}) RETURN e
  UNION MATCH (e:CaseResolved)-[:case]->(:CaseOpened)-[:about]->(:PackageScanned)-[:assignment]->(:PackageAssigned)-[:package]->(:PackageRegistered {id: $pkg}) RETURN e
}
RETURN e ORDER BY e.occurredAt, e.id   // list: each e mapped in TypeScript
```

**CasesAboutScan** (`:193-204`)

```cypher
CALL {
  MATCH (e:CaseOpened)-[:about]->(:PackageScanned {id: $scan}) RETURN e
  UNION MATCH (e:CaseResolved)-[:case]->(:CaseOpened)-[:about]->(:PackageScanned {id: $scan}) RETURN e
}
RETURN collect(DISTINCT CASE WHEN e:CaseOpened AND NOT EXISTS { (:CaseResolved)-[:case]->(e) } THEN e.id END)
```

**CasesByDepot** (`:206-217`)

```cypher
CALL {
  MATCH (e:CaseOpened)-[:about]->(:PackageScanned)-[:shift]->(:ShiftStarted)-[:courier]->(:CourierOnboarded)-[:depot]->(:DepotOpened {id: $depot}) RETURN e
  UNION MATCH (e:CaseResolved)-[:case]->(:CaseOpened)-[:about]->(:PackageScanned)-[:shift]->(:ShiftStarted)-[:courier]->(:CourierOnboarded)-[:depot]->(:DepotOpened {id: $depot}) RETURN e
}
RETURN collect(DISTINCT CASE WHEN e:CaseOpened AND NOT EXISTS { (:CaseResolved)-[:case]->(e) } THEN e.id END)
```

**CaseResolution** (`:219-226`)

```cypher
MATCH (e:CaseResolved)-[:case]->(:CaseOpened {id: $`case`})
RETURN count(e) > 0
```

### 7.3 The same queries as reducers (for QL02)

What QL02 checks on at least 500 histories each against the folds above (the result is §7.4). The answers change
shape where a list was folded again by its caller (`openCases`, a helper `Company.ts` had before QL03a), so the requirements and
rules over them change with them.

| Query | Reducer fold | Fits? | The caller then reads |
|---|---|---|---|
| CurrentAssignment | `f.all({ assignments: f.count(), courier: f.latest("PackageAssigned", "backlinks.courier") })` (QL03a adds `assignment: f.latest("PackageAssigned", "id")`, which the company's story shows) | yes | `assignments === 0` (requirement), `<= 1` (rule) |
| Scans | `list` as today | a list, not `reduce` | — |
| PackageTimeline | `list` as today | a list | — |
| CasesAboutScan | `f.set("CaseOpened", "id").exclude("CaseResolved", "case")` (the open cases) | yes: `openCases` becomes the anti-join | `open.length === 0`, `<= 1` |
| CasesByDepot | as CasesAboutScan | yes | as above |
| CaseResolution | `f.exists()` as today | yes (already) | unchanged |

Printed, they are §7.2's blocks since QL03a. Two details differ from this section's first sketch: a reducer that
is the whole fold (CasesAboutScan's `set`) prints with no alias, as `exists()` always did; and a fold using
`latest` or `first` ends with the one-line legend of §7.1 (open point O7).

In CasesAboutScan the revoker's leaf (`CaseResolved` tracing to the scan by `case.about`) is implied by the edge
`(:CaseResolved)-[:case]->(e)` and `e`'s own leaf, so the braces carry no conditions. Four of six fit reducers,
two are lists and none needs `reduce`: above the study's "about half" threshold (§5 there), on a small sample;
QL02 adds RouteLab's.

### 7.4 What QL02 found

The kit of §2 and the triples of §3.2 are written in memory, internal and unexported
(`packages/causalog/src/internal/Reducers.ts` then; QL03a promoted it to `src/Reducer.ts`), and the
company's queries in reducer form are checked in `examples/company/test/reducers.test.ts` (in `Company.ts` since
QL03a, the list folds kept in the test as its baseline). On 2,000 generated histories (V01's
generator, the memory store, up to 40 events, 2 roots per tag), a fifth of them with a child claiming an
`occurredAt` before its parent's, each query is checked at every parameter value the history offers, and on at
least 500 histories each: the reducer answer equals today's answer after the mapping below, and the answer and its
witness are the same in every arrival order V02 gives (every order up to 5 source events, 24 seeded samples and
the three adversarial orders beyond), folded with `add` one event at a time, and in batchings of each order folded
to states and merged with `combine`, in order and reversed. Semilattices are also given every event twice.

| Query | Verdict | Reducer form | Mapping from today's answer | Reason |
|---|---|---|---|---|
| CurrentAssignment | **fits** | `all({ assignments: count(), courier: latest("PackageAssigned", "backlinks.courier") })` | `assignments` is the list's length; `courier` the last entry's courier, `none` when empty | the callers read the length only; the list's last entry is the latest by stamp |
| Scans | **stays `list`** | — | — | the answer is the events themselves, in order; no reducer keeps a per-event row |
| PackageTimeline | **stays `list`** | — | — | as Scans, over five tags with a different row per tag |
| CasesAboutScan | **fits** | `set("CaseOpened", "id").exclude("CaseResolved", "case")` | `openCases(entries)`, sorted by code point (§3.3) instead of by stamp | the callers read the open cases' count; the anti-join is what `openCases` computed |
| CasesByDepot | **fits** | as CasesAboutScan | as CasesAboutScan | as CasesAboutScan |
| CaseResolution | **fits** | `exists()` | none | already a reducer |

None needs `reduce`. Checked on 2,000 histories: CurrentAssignment on 1,666 (1,049 with two or more assignments),
CasesAboutScan on 889 (605 with an open case, 445 with a resolution), CasesByDepot on 1,927, CaseResolution on
641 (506 resolved). A `groupBy` not in the company (the open cases, count and latest reason per package, over every
case event) is checked the same way against each package's PackageTimeline, on all 2,000.

Beyond the two changes to §3.2 (`count`/`sum` carry contributors; `groupBy` keeps revokers with no path):

- **The order changes, the length does not.** A `set`'s answer is sorted by value, so CasesAboutScan's open cases
  come in id order where `openCases` gave stamp order. Nothing in the company reads the order (`NoOpenCase`,
  `OneOpenCasePerScan` read the length).
- **Exactly-once by id is visible in the test.** Two plan events recording one fact (`oneFactPer`) are one stored
  event; a test that folds the plan's events rather than the store's counts it twice. The reference engine reads
  the store's set, so it does not.
- **Nested selectors and `list` inside `all` were not needed** (O3, O4): no company fold asks for either.
- **RouteLab's sample is not counted.** Its source is not in this repository; the company's six folds are the
  whole sample, so the "about half" threshold rests on them alone.
- **Owner decisions followed as recommended, not depended on**: DR-77's shapes (`set` a sorted array, `groupBy` a
  record keyed by id, `Option` in the type); DR-75 and DR-76 are not touched (no `rows`, no fingerprints).

---

## 8. Open points

### 8.1 For the owner (proposed decision ids)

| Id | Decision | Recommendation | Todos |
|---|---|---|---|
| DR-75 | Drop `rows(handlers)` from the fold kinds (`queries.md` §1's last row): an analysable query's table is derived from its reducers (§5), and tables written by handlers stay declared projectors (Q08), not a query fold | **Decided** (2026-12-13) | QL03b, T36a, Q08 |
| DR-76 | Strict fingerprints: reducer specs hashed as data; no `foldVersion`; a fold whose logic is a function is never kept beyond one process; `list` gains a selector-record form; each read tag's revision count hashed (§6.3; the note first proposed a `foldVersion`) | **Decided** (2026-12-13) | QL03a, Q07, L02 |
| DR-77 | Reducer answers are JSON-shaped: `set` a sorted array, `groupBy` a record keyed by id, `Option` encoded as `null` on the wire through a derived answer schema the Api uses (§2.2, §4.6) | **Decided** (2026-12-13) | QL03a, U01, U02 |

### 8.2 Decided here, with a recommendation where another todo finishes it

| | Point | Recommendation | Who |
|---|---|---|---|
| O1 | `wins: "earliest"` and `rank` on upsert groups (§5.5) | add both to the pure intents; without them, `first`/`min`/`max` use candidate rows | T36a |
| O2 | `Intent.ts`'s premise that a delete's stamp exceeds its target's is not enforced (§5.4) | record it in T36a; keep `exclude` off deletes either way. A check at append (a child's `occurredAt` not before its parents') would restore the premise but refuses real clock skew; not recommended | T36a |
| O3 | Nested payload paths in selectors | top-level fields only in QL03a (QL02: the company needs none); add paths when RouteLab's sample needs them (each step is `->` in Postgres and a JSON path in SQLite, and doubles the selector type's size) | QL02 |
| O4 | `list` inside `all` | no; QL02 found no company query that needs both | QL02 |
| O5 | Postgres plans for `array_agg(…)[1]` and `exclude`'s subquery | `EXPLAIN` on the company benchmark in QL03a; `DISTINCT ON` / `LATERAL … LIMIT 1` if costly | QL03a |
| O6 | SQLite 3.44 for ordered aggregates | require it and check at layer start; Node 24 ships 3.54 (checked); Node 22's and Durable Objects' versions **unverified**: QL03a's Node 22 CI job and C12 confirm | QL03a, C12 |
| O7 | `latest` and `first` are not Cypher aggregates | print them with a legend; QL08 parses them as names of its own | QL07, QL08 |
| O8 | Reducers over personal fields | refuse `sum`/`min`/`max`/`set` over them, `latest`/`first` give the opaque value (§6.1) | PD todos (0.4) |
| O9 | Queries that are not warmable (`anyRole` anchors, parameters outside anchors) | SQL only; Q07 reports them when a policy asks for warmth | Q07, QL03b |
| O10 | Type cost of a reducer record | about 1,600 instantiations per definition in the sketch (§2.7); QL04 measures at 100, 300 and 600 events | QL04 |
| O11 | Events the memory store holds without `backlink_paths` | `groupBy` walks each event's backlinks through `getById` for them | QL03a |

---

## 9. What each todo builds from this note

| Todo | Builds |
|---|---|
| QL02 | §7.3 on memory against today's folds, 500 histories each, and the same table for a RouteLab sample |
| QL03a | §2 in `src/Fold.ts` and `src/Query.ts` (the kit, `spec`, `FoldKind`), §3.2 triples and their property tests, §4 on Postgres and SQLite with the conformance suite, §4.6's answer schema, §6.1's warning and problems, §6.2, §6.3. **Done**: §10 |
| QL03b | §5 over T36a's intents, Q06's fold caches holding §3.2's states, §3.4's `Queries.explain`. **Done** but `explain`: §11 |
| QL07 | §7.1 as `Query.toCypher`, with §7.2 as its snapshot test |
| T36a | §5.5 |

---

## 10. What QL03a built, and what it changed here

Built: the kit (`src/Reducer.ts`, its members on `FoldKit`), the triples with their laws tested per reducer
(`src/test/Reducer.test.ts`: `add` commutes, `combine` associative and commutative and agreeing with `add`,
idempotent for semilattices, on generated events with colliding stamps and non-BMP ids), `ReducerSql` on Postgres
and SQLite (`src/ReducerSql.ts` plans; each store's `src/ReducerSql.ts` renders), `Queries.run` choosing it,
fold-cache keys, fingerprints (§6.3), `Model.make` (§6.1, but `ReducerOverPersonalField`, which waits for
personal fields), V04 (§6.2), `Query.describe` (§7.1), `Query.answer` and the Api encoding with it (§4.6), and the
company's four reducer queries. The conformance suite (`reducerContract.ts`, a shop domain covering every reducer,
`exclude` with a revoker dated before its candidate, `groupBy` over one- and two-hop paths, a revoker with no
path, optional fields and a non-BMP string) answers equally on memory, SQLite, and Postgres 16 and 17;
`examples/company/test/stores.test.ts` runs every company query on the three stores over 40 generated histories.

Changed or settled while building:

- **`list` of selectors** (DR-76): `f.list({ k: selector, … })`, spec `{ _tag: "List", fields }`, rows of the
  selected values (absent ones `undefined`) in `(occurredAt, id)` order. It is a whole fold (not in `all`), folded
  in process on every store; its spec is fingerprinted and keys the fold cache.
- **Witnesses are a run option** (§3.4): `Queries.explain` does not exist yet (QL03b), so
  `Queries.run(q, p, { explain: true })` answers with the reference engine and adds `witness`. `Witness` gains
  `Folded` for `list` and `reduce`, and is `None` for an empty `exists()`/`count()`.
- **`count` and `sum` keep their contributors as a tree**, so adding one and combining two is constant time (the
  spike appended to an array, quadratic over a fold); `set`, `exclude` and `groupBy` gain a batch `addMany` that
  copies their maps once per batch, which `run` and fold caches use. The laws are tested on `add` and `combine`,
  and `addMany` against `add`.
- **`groupBy`'s paths are typed** against the registry's events (`FoldKit<Ev, Events>`; `Query.make` passes
  `Reg["events"]`), by walking the given path step by step rather than with `PathsTo` (which enumerates every path
  to depth 6: about 1,500 instantiations per query, `bench/types/RESULTS.md`, "QL03a"). A path that does not end
  at the key's tag is a type error and, through a cast, `ReducerPathMissing`. `inner` may be a reducer or a record
  (an implicit `all`).
- **Type cost** (O10, re-measured): on the literal registry at 300 events a reducer query costs 2,099 (one
  registry) and 3,159 (modules) instantiations, under a command's 3,804 and 3,630, and its check time is at or
  under a command's; the chained registry does not fit, as QL04 found.
- **The SQL plan declines** what it cannot answer exactly, and the reference engine answers instead: a `payload`
  selector over a tag with a payload revision (stored rows may hold an older shape, which only decoding
  upcasts), a tag with an added backlink (`parents` derived on read), `min`/`max`/`set`/`sum` over a field with a
  transformed schema, and a selector the registry does not declare. A fold cache in context takes precedence over
  SQL (the warm state is what the caller asked for).
- **Selected values travel as JSON text** from both stores (Postgres `jsonb` cast to text; SQLite's `->`, which
  keeps JSON booleans, where `json_extract` gives `0`/`1`), so one decoder serves both. A JSON `null` is no value:
  Postgres `NULLIF(…, 'null'::jsonb)`, SQLite `json_extract(…) IS NOT NULL`.
- **`sum`'s non-integer check is a column** (`nonInteger`: how many selected values are not integers) rather than
  `::bigint`, so both stores refuse alike with `Reducers.ValueNotInteger` instead of Postgres failing the statement.
- **`exclude` in Postgres** uses the outer alias `e` and the subquery alias `r`; the compiled WHERE names columns
  unqualified and resolves to `r` inside, as §4.3 said (checked on Postgres 16 and 17).
- **`groupBy` in the reference engine** reads the ancestors a multi-hop path passes through with `getById` before
  folding (`FoldContext.lookup`), on every store (open point O11 settled that way; `backlink_paths` are not read).
  A requirement over a `groupBy` with a multi-hop path has no such read and fails `Reducers.KeyUnresolved`.
- **Printing** (§7.1): a single reducer prints with no alias; `latest`/`first` add the legend line; a `groupBy`
  over one tag puts the key leg in the `MATCH`, over several an `OPTIONAL MATCH` per tag and a `coalesce`; a
  revoker's own leaf conditions are not printed inside `NOT EXISTS { … }` (they are implied in every company
  query).
- **Not built**: `exclude` with a payload condition on the revoker (`query-decisions-explained.md` §2.4's
  example), nested selectors (O3), `list` inside `all` (O4), `EXPLAIN` on the company benchmark (O5: the
  statements are as §4 wrote them, `array_agg(…)[1]`), and a SQLite version check at layer start (O6: Node 24's
  3.54 runs every statement; Node 22's is unverified).

---

## 11. What QL03b built, and what it changed here

Built: §5.5's two asks in the intent algebra (`wins: "earliest"`, `rank`), declared per stamp group and rendered by
both emitters; `projector/Warm.ts`, which derives §5.1's tables and §5.2's intents from a reducer spec, keyed as
§5.3 says, and reads the answer back; `Warm.projector` (a declared projector the runtime runs) and `Warm.reads`
(the internal `WarmFolds` service `Queries.run` consults first). Tested in memory over 1,000 histories per reducer
form and on Postgres 16 and 17 (direct emission in any arrival order; end to end with the runtime, against
`ReducerSql`, the reference and a fold cache, the company's four reducer queries included).

Changed or settled while building:

- **Ordered groups take no delete.** An earliest or ranked group keeps only its winning write, so a tombstone above
  the winner would hide the group although a write it beat is stamped after the tombstone. The algebra documents
  it, and the emitter refuses a delete on a table with an ordered group (`ORDERED_DELETE`); warm tables never
  delete. The revival law therefore covers plain groups only. A write that does not carry its group's declared
  order is `GROUP_ORDER`.

  **Decided (DR-78, owner, 2026-12-13): an ordered group refuses deletes.** `ORDERED_DELETE` stays a refusal, not
  a gap to close. A declared projector that needs both an earliest (or ranked) value and deletes keeps the earliest
  value in a separate table, keyed like the main one, with no delete: the main table holds the plain groups and
  takes deletes and tombstones as usual, and the reader joins the two. For example, a package's `firstScannedAt`
  (`wins: "earliest"`) goes in `package_first_scan`, while `package` takes the delete of a withdrawn package; a
  withdrawn package then has no `package` row, and its first scan stays answerable. Warm tables are unaffected:
  they never delete.
- **The order lives on the declaration as well as on the intent.** The emitter compares the group's declared rank
  columns (text by code point, `COLLATE "C"`); the intent's `rank` is what the algebra compares. An unwritten
  ordered group (event `''`) loses to any write, as `-infinity` does for a plain one.
- **Columns are `f<i>`**, numbered in the spec's field order, not named by the field path (§5.1): field names need
  not be identifiers, and the answer is rebuilt from the spec. Values are stored as their encoded JSON text, so one
  decoder serves the warm read and a revised tag is warmable (its events are upcast before the handler sees them).
- **`count` and `sum` are logged deltas** (`deltas: { undo: true }`): the contribution log makes a delta once per
  event and key across batches, so a redelivered event counts once (the plain delta is once per event only within
  a batch; the Postgres test found it). `sum` also counts the non-integers it saw (`f<i>__x`), so the warm read
  fails as the other engines do.
- **A delta on a table with stamp groups** names every group's stamp unwritten in its `INSERT`: Postgres checks
  `NOT NULL` before `ON CONFLICT`, so the statement failed even when the row existed.
- **Revocations are keyed by the candidate, the parameters and the revoker's group** (`''` for a revoker with no
  path), and a candidate is revoked by its own group's or an unkeyed revocation: exactly §3.2's in-memory rule. A
  revoker whose path does not resolve revokes nothing, as in memory (the SQL of §4.3 would count it; no generated
  history has told them apart).
- **Keys**: parameters are found by calling the sources with stand-in ids; a leaf must anchor every parameter once
  (`tracesTo(p, { via })` or `.only(p)`); an `and`, `anyRole`, a path-free anchor, a parameter elsewhere, and a
  role path left without a parameter (it would match as a superset without `backlink_paths`) are not warmable.
  Ancestors along a path are read through the runtime's batched `lookup.event`.
- **Freshness**: a warm table answers only when the projector's checkpoint is exactly the frontier asked for
  (read before and after the rows); behind or ahead, `Queries.run` falls through to the fold cache, SQL or the
  reference. Q07's policies decide when to wait instead.
- **Not built**: `Queries.explain` from the `__by` columns (a `count`'s witness needs every contributor, which the
  warm row does not keep), SQLite warm tables, dropping a warm table its query no longer names, and Q07's surface.
