# Three query decisions, explained with examples (DR-75, DR-76, DR-30)

**Date:** 2026-12-13. **Status:** explanation for the owner, who asked for the reasoning and an example behind
each of these decisions before deciding. It decides nothing itself. The decisions are proposed in
[`reducers.md`](reducers.md) §8.1 (PR #135; DR-75, DR-76) and in the decision register (DR-30). DR-77
(JSON-shaped reducer answers) was decided on 2026-12-13 and is not repeated here. Background:
[`query-language.md`](query-language.md) §3 (reducers) and the T36a work in PR #134 (the intent algebra).

The examples use the shipping company of [`target-api.md`](target-api.md) §1: a `DeviceIssued` event backlinks
the device (`device`) and the person who gets it (`holder`); a `DeviceReturned` event backlinks the issue it ends
(`issue`). Timestamps are each event's `occurredAt`, the time the writer claims it happened.

---

## 1. DR-75: why `rows(handlers)` is redundant

### 1.1 What `rows(handlers)` was going to be

`queries.md` §1 listed a fifth fold kind, planned for T36a: `rows(handlers)`. Its answer is a table built by
per-event handlers, each returning **intents** (the projector writes of `src/projector/Intent.ts`: `upsert`,
`insert`, `delta`, `del`, plus the escapes `restate` and `raw`). It is today's relational projector, moved inside
a query.

```ts
// rows(handlers): "who holds each device", written as handlers
export const DeviceHolders = Query.make("DeviceHolders", {
  description: "The current holder of each device.",
  params: {},
  sources: () => Filter.tag("DeviceIssued", "DeviceReturned"),
  fold: (f) =>
    f.rows({
      DeviceIssued: (e) => [
        upsert("holders", { device: e.parents.device }, { holder: e.parents.holder }, stamp(e)),
      ],
      DeviceReturned: (e) => [
        // The return backlinks the issue, not the device: the handler must find the device another way.
        del("holders", { device: e.paths.issue.device }, stamp(e)),
      ],
    }),
})
```

### 1.2 The same query in reducers

```ts
fold: (f) =>
  f.groupBy("DeviceRegistered", { DeviceIssued: "device" },          // one row per device
    f.latest("DeviceIssued", "parents.holder")                      // the most recent issue's holder…
      .exclude("DeviceReturned", "issue"))                           // …unless a return ends that issue
```

### 1.3 Side by side

| Question | `rows(handlers)` | Reducers |
|---|---|---|
| What the author writes | which table, which key, which columns, which intent, for each tag | what the answer is (`latest`, `exclude`); the table follows |
| Is the key right? | trusted: a handler can key a row by anything, including a value that is not an ancestor, and the creating-event rule (T36a) must be checked per handler | by construction: a `groupBy` key is an ancestor reached by a declared path (`reducers.md` §5.3) |
| Arrival order | correct only if every handler's intents commute (the creating-event rule plus causal deletes); a handler that `restate`s or runs `raw` SQL is order-dependent | always: every reducer is a semilattice or an exactly-once monoid (`reducers.md` §3.1) |
| A return whose clock says it happened before its issue (a phone's slow clock) | the `del` above is stamped *before* the upsert it should delete, so the stamp rule keeps the holder: **wrong answer** (§3 below explains why stamps decide) | `exclude` is two grow-only sets read as an anti-join, so stamps don't matter: **right answer** (`reducers.md` §5.4) |
| Answer without a database | needs `ModelTable` (the reference applier) to simulate tables; `restate`/`raw` need SQL | the in-memory triple, the same everywhere |
| One-shot SQL (no warm table) | none: the handlers only describe writes | one `SELECT … GROUP BY` (`reducers.md` §4) |
| Fingerprint (DR-76) | handlers are functions: invisible | the spec is data: every change is visible |
| Printed as a pattern (QL07) | no | yes |

### 1.4 Why it is redundant, not merely worse

Split the handlers a `rows` fold could contain into two kinds.

1. **Handlers that only emit `upsert`/`insert`/`delta`/`del`, keyed by an ancestor, with values read from the
   event.** Every such handler is one reducer: an LWW `upsert` is `latest`, an `insert` is `first` (or `exists`),
   a `delta` of 1 is `count` and of a value is `sum`, a causal `del` is `exclude`. `reducers.md` §5.2 is exactly
   this table read backwards: it shows each reducer *becoming* those intents when kept warm. So for this kind,
   `rows` is the reducers spelled by hand, with the checks removed.
2. **Handlers that compute (`restate`, `raw`, arbitrary values, keys that are not ancestors).** These cannot be
   analysed, and they already have a home: **declared projectors** (todo Q08), which are handler-written tables
   with their own DDL, migrations and smart tags, kept for read models that must match an existing table byte for
   byte. A `rows` fold of this kind would be a second spelling of a declared projector.

Kind 1 duplicates reducers and kind 2 duplicates declared projectors. `rows` would be a third way to write a
table, with neither the reducers' guarantees nor the declared projector's control. **Recommendation: drop it
(DR-75).** A table is either derived from reducers (QL03b) or declared (Q08).

What dropping it does not lose: the intent algebra stays, as the machinery both of them write through. Only the
*authoring* form inside `Query.make` goes.

---

## 2. DR-76: how a fold's logic can change while its fingerprint stays the same

### 2.1 What the fingerprint is for

A query's fingerprint is a hash that says "this definition is the same as before". The deployment manifest
records it (`queries.md` §10), and under a materialisation policy (0.3) a changed fingerprint means "the stored
table was built by different logic: rebuild it from the log". If the logic changes and the fingerprint does not,
the table keeps answers computed the old way and starts mixing in answers computed the new way.

### 2.2 What it hashes today

`queryFingerprint` (`packages/graph-eventstore/src/Deployment.ts:164-185`) hashes the query's name, its
parameters' schema and its sources' shape. Its own comment says: **"The fold is a function and is not hashed."**

### 2.3 The example

```ts
// loans.ts, version 1
export const Loans = {
  empty: [] as ReadonlyArray<LoanId>,
  apply: (open, e) => (e.tag === "BookLoaned" ? [...open, e.id] : open.filter((id) => id !== e.parents.loan)),
}

export const OpenLoans = Query.make("OpenLoans", {
  description: "The book's open loans.",
  params: { book: Id("BookAdded") },
  sources: ({ book }) => Filter.tag("BookLoaned", "BookReturned").tracesTo(book, { anyRole: "BookAdded" }),
  fold: (f) => f.reduce(Loans.empty, Loans.apply),
})
```

Months later someone changes `loans.ts` so that a return recorded as damaged does **not** close the loan (the
book goes to repair, and the loan stays open until a fee is paid):

```ts
// loans.ts, version 2: only apply changed
apply: (open, e) =>
  e.tag === "BookLoaned" ? [...open, e.id]
  : e.payload.condition === "damaged" ? open
  : open.filter((id) => id !== e.parents.loan),
```

`OpenLoans` itself is untouched: same name, same parameters, same sources. **Its fingerprint is identical.** If
`OpenLoans` is materialised, the deploy sees no change and does not rebuild. Loans returned damaged *before* the
deploy are closed in the table; loans returned damaged *after* it stay open. The table now answers by two rules at
once, and nothing reports it.

Hashing the function's text would not fix it reliably. `Loans.apply.toString()` changes when someone reformats the
file, which forces a needless rebuild. It does *not* change when the logic lives in a helper the function calls
(`apply` calling `isReturnFinal(e)` defined elsewhere), which misses the change. JavaScript gives no way to hash
"what this function means".

### 2.4 Can a strict algebra make it impossible?

**Yes, for every fold whose logic is data, and that is the real fix.** A reducer fold's spec is plain data:
tags, selector strings like `"payload.condition"`, exclusions (`reducers.md` §2.6). Its fingerprint hashes that
spec (`reducers.md` §6.3), so *any* change to the logic changes the hash, automatically. There is nothing to
forget and nothing to bump.

`OpenLoans` in reducers, with the version 2 rule:

```ts
fold: (f) =>
  f.set("BookLoaned", "id")
    .exclude("BookReturned", "loan", { where: { "!=": [{ var: "condition" }, "damaged"] } })
// spec: { _tag: "Set", tag: "BookLoaned", select: "id",
//         exclude: { revoker: "BookReturned", via: "loan", where: { "!=": [ … "damaged" ] } } }
```

Here the changed rule *is* part of the spec, so the fingerprint changes and a materialised table is rebuilt.
(`exclude` with a payload condition on the revoker is not in the note's reducer set yet. It is a JSONLogic
predicate on the revoker's leaf, which sources already support; QL03a would add it.)

What remains outside the algebra:

| Fold | Logic is | Fingerprint covers it? |
|---|---|---|
| reducers | data | yes, automatically |
| `exists()`, `count()` | fixed | yes |
| `list(f)` with a function `f` | a function | no |
| `list` with a selector record (`f.list({ at: "payload.at", by: "parents.holder" })`) | data | yes (a small addition) |
| `reduce(init, step)` | a function | no |

Two policies are possible for the last two rows.

- **(a) Strict.** A fold whose logic is a function can never be stored beyond one process: no materialised table
  and no persistent fold cache. It runs live, cached only in memory (Q06), and that cache dies with the process at
  the next deploy, so it can never outlive a code change. To materialise a timeline, the author writes `list` with
  a selector record or moves to reducers. No `foldVersion` field exists, so the mistake of forgetting to bump it
  cannot happen either.
- **(b) `foldVersion`** (the note's proposal). A function fold may be stored if it declares `foldVersion: n`, and
  the author must bump `n` whenever the logic changes. It is more flexible, but correctness rests on a human
  remembering.

**Recommendation, revised from the note: (a), with `list` gaining the selector-record form.** It matches the
owner's instinct and the rest of the design: the escape hatch stays usable, and it stays visibly non-persistent.
If a real need to persist a `reduce` appears later, (b) can be added then. Adding (b) later is backwards
compatible; removing it would not be.

### 2.5 One hole remains even in the strict algebra

A payload revision changes answers without changing any query. `revisePayload` (registry evolution) carries an
upcast function that turns old payloads into the current shape. If a revision's upcast changes (say, a missing
`condition` used to default to `"good"` and now defaults to `"damaged"`), every fold over that tag changes
meaning. So a reducer fold's fingerprint should also hash the **revision count of each tag its sources read**.
Revisions are append-only, so a new upcast is a new revision and a new count. Editing an existing revision in
place should be refused by the evolution rules. Whether `Registry` already refuses it is **unverified**, and
QL03a should check.

---

## 3. DR-30: why a deleted projector row comes back, and the tombstone that stops it

This is about projector tables kept warm in Postgres (and SQLite later): the tables a materialised query or a
declared projector writes. Two failures, both from events arriving in a different order from the order their
`occurredAt` stamps say they happened.

### 3.1 How a warm table decides "which write wins"

Each row (or group of columns) keeps the **stamp** of the write it holds: `(occurredAt, event id)`. A new write
replaces the row only if its stamp is greater: "last writer wins by stamp", not by arrival. That is what makes the
table the same whatever order events arrive in. T36a's permutation law tests exactly this, and it passes 1,000
runs on the in-memory reference (`ModelTable`, PR #134).

Arrival order really does differ from stamp order. A courier's phone records events offline and syncs hours
later. Two replicas merge. A projector replays from a backup.

### 3.2 Failure 1: the deleted row comes back (B12)

Table `holders(device PRIMARY KEY, holder, stamp)`. Events, in the order they **happened**:

| `occurredAt` | Event | Meaning |
|---|---|---|
| 10:00 | `DeviceIssued` e1 (device D, holder Ann) | Ann gets D |
| 11:00 | `DeviceIssued` e2 (device D, holder Bob), recorded offline on Bob's phone | D passed to Bob |
| 12:00 | `DeviceRetired` e3 (device D; a tag invented for this example) | D is scrapped: the row is deleted |

The order they **arrive** at the projector: e1, e3, then e2 (Bob's phone syncs at 15:00).

| Arrival | Today (the delete removes the row) | With a tombstone |
|---|---|---|
| e1 | insert `(D, Ann, 10:00)` | same |
| e3 | `DELETE … WHERE device = D`: the row is gone | the row stays, marked `__deleted = 12:00`; readers don't see it |
| e2 | upsert `(D, Bob, 11:00)`: there is no row, so it **inserts one**. D is back, held by Bob | upsert stamped 11:00 against a row deleted at 12:00: 11:00 < 12:00, so **it loses** and D stays retired |
| **Answer** | D held by Bob: **wrong**. D was scrapped at 12:00, after Bob got it | D retired: **right**, and the same answer as any other arrival order |

The delete must leave something behind that remembers *when* it happened, or a later-arriving but earlier-stamped
write has nothing to lose against. That memory is the **tombstone**. (A write stamped *after* 12:00, say D
un-retired at 13:00, would correctly revive the row: 13:00 > 12:00.)

### 3.3 Failure 2: a write that arrives before its row exists is dropped

Some tables have **insert-only columns**, written once by the event that creates the row and never updated, and
every other write is an update of an existing row. Example: `packages_by_ref(ref PRIMARY KEY, registeredAt
insert-only, lastScanAt)`, created by `PackageRegistered` and updated by `PackageScanned`, keyed by the
package's printed reference.

A courier scans a label offline at 09:00; the office registers the package at 09:30; the phone syncs at 10:00.
In the store each event is valid on its own, because the scan carries the reference in its payload and does not
backlink the registration. But at the projector the scan's update arrives **before** the row exists.

| | Today | With a hidden placeholder row |
|---|---|---|
| scan (update, stamp 09:00) | no row to update: counted as a "miss" and **dropped** | a placeholder row `(ref, lastScanAt = 09:00)` is kept, hidden from readers because its creating columns are missing |
| registration (creates, 09:30) | row created with `lastScanAt` empty | the placeholder is completed with `registeredAt`, becomes visible, and keeps `lastScanAt = 09:00` |
| **Answer** | the package was never scanned: **wrong** | scanned at 09:00: **right** |

T36a calls this a **shadow row**. It solved it in the in-memory reference. The Postgres emitter still drops the
write, pinned by a failing test in PR #134. (For reducer tables this case cannot arise: a reducer's key is always
an ancestor, so its creating event is in the store first, `reducers.md` §5.3. It arises for declared projectors
keyed by values, like the reference here.)

### 3.4 The two shapes for storing it

| | **A. A `__deleted` column on each table, hidden by a view** (recommended) | **B. A separate tombstone table per projector table** |
|---|---|---|
| Storage | the deleted row stays, with `__deleted` set to the delete's stamp; a placeholder row has its creating columns null | `holders__tombstones(device, deleted_stamp)`; the main row is really deleted |
| Write path | one statement: the upsert's guard becomes "replace only if my stamp beats both the row's stamp and `__deleted`" | every upsert must also read the tombstone table, and a delete writes two tables in one transaction |
| Readers | read the view `holders` (`WHERE __deleted IS NULL AND <created>`); the table is renamed under it | read the table anti-joined with its tombstones, or a view doing that |
| Shadow rows (failure 2) | the same mechanism: a row the view hides until its creating columns arrive | needs a second side table, or columns on the main table anyway |
| Migration (T36b) | add one nullable column, rename the table, create the view: re-runnable | create a table per projector table; no change to existing rows |
| Growth | deleted rows are never removed; pruning them is safe only once no older write can still arrive, which offline devices make hard to know | the same, in the side table |

**Recommendation: A**, because one column handles both failures, and the write path stays one statement. The
cost is that every reader must go through the view, and deleted rows accumulate until a pruning rule exists. That
rule can come later: it is safe to prune a tombstone once every device's acknowledged sync position is past it.

---

## 4. Summary for deciding

| Decision | Recommendation | In one line |
|---|---|---|
| **DR-75** | drop `rows(handlers)` | it is either reducers without their checks, or a declared projector by another name |
| **DR-76** | **revised:** strict, no `foldVersion`; function folds are never persisted beyond one process; `list` gains a selector-record form; fingerprints also hash each read tag's revision count | logic that is data fingerprints itself, and logic that is a function is never stored where an old version could linger |
| **DR-30** | a `__deleted` column hidden by a view (A) | a delete must remember *when* it happened, or a late, older write brings the row back |
