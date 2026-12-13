# A query language for the event DAG: effect-qb, Acadia, and where they would apply

**Date:** 2026-12-13. **Status:** research study; its direction was **accepted by the owner on 2026-12-13
(DR-74)**, nothing built yet. Section 3.7 (Cypher and GQL) was added the same day at the owner's question. Written
for the owner, who finds a principled query language interesting for this project. It surveys two sources of ideas, effect-qb and Acadia,
asks where each would apply in the library, sketches a constrained query algebra over the event DAG, and ends with
options, a recommendation and todos placed after 0.1. Its decision is DR-74 (`../decisions/README.md`). Words follow `../decisions/2026-12-domains-and-vocabulary.md`.

Citations: paths in this repository are relative to its root, with line numbers as of commit `e966486`
(`origin/main` on 2026-12-13). effect-qb is cited at **0.24.1**, the copy vendored read-only in RouteLab's monorepo
(`.repos/effect-qb`, last commit 2026-10-06), as `qb:` for `packages/querybuilder/src/` there; what changed up
to the current release, **0.26.1** (npm, published 2026-12-12), is taken from its changelog and README on GitHub. Acadia
is cited from its examples and resources repositories and from the API documentation its site serves (the site
renders client-side; the documentation is the JSON file
`https://acadia.engineering/_/b402657d5d465b957c7a261e3033d6e9e77761e7.json` and the overview
`https://acadia.engineering/_/4f56ea294425ed942aafa5c6c4ca9e82beebac04.md`, both read on 2026-12-13; quoted below
as `acadia-docs: Module.name`). Anything marked **(unverified)** comes from memory or a secondary source.

---

## 0. Summary

1. **effect-qb is a typed SQL builder, and only SQL.** Tables are declared with Effect Schema; a query is an
   immutable plan value; three renderers turn a portable plan into Postgres, MySQL or SQLite text; an executor
   decodes rows through the projection schemas. Its strength is at the type level: inferred row types, nullability
   narrowed by predicates, dialect checks. It has no in-memory interpreter, it follows each database's null
   semantics, and its types pay off only where SQL is known statically. **Where the library builds SQL at run time
   from data (the filter compilers, the conflict check, the relation index), effect-qb would be an AST and two
   renderers, not a type checker. Where the SQL is declared statically (projector tables, their DDL and their
   emitted writes), it fits, as the 2026-10-15 findings (§4.6) already planned.**
2. **Acadia is a language whose queries are a closed set of combinators**, and the closedness is the point:
   no recursive functions or values in database modules (so every query terminates and there is no 1+N query),
   `Rows` cannot be held in the middle of a transaction (a type class, `rowless`, enforces it), aggregation only
   through a fixed `Reducer` algebra combined applicatively, joins only as keyed `intersect`/`diff`/`union`,
   limits only with an order (`limitBy`, no `OFFSET`), every table read through a mandatory security policy, and a
   whole-program static evaluation that normalises a query into one SQL statement. It gives up general
   recursion, arbitrary folds, ad-hoc SQL features and an open licence. It does **not** claim incremental
   maintenance; that is a property this library would get from the same constraints, not one Acadia advertises.
3. **This library has already taken Acadia's first constraint without naming it.** Recursion over the DAG was
   moved to the write path: each event stores its ancestor closure and its backlink paths at append
   (`flat_ids`, `backlink_paths`), so every lineage question is a membership test, not a traversal
   (`docs/architecture/authorization.md` §4.3 rejects recursive CTEs and graph engines). The authorization
   design (`authorization.md` §5.1) is a second, explicitly constrained language. What is *not* constrained is
   the fold: `Fold.reduce` takes any TypeScript step function, so nothing about it can be analysed, compiled or
   maintained incrementally except by running it.
4. **The principled language worth having is a fold algebra, not a SQL replacement.** Sources stay as they are
   (filter expressions, already data). The fold becomes a record of **reducers** from a closed set (`exists`,
   `count`, `latest` and `first` by stamp, `set`, `sum`, `min`/`max`, `groupBy` an ancestor path, `exclude` the
   events a revoker backlinks), each a commutative semilattice or an exactly-once monoid. From one definition
   come the in-memory answer, a SQL statement (`GROUP BY` over the lineage probe), an incremental state that
   ignores arrival order (late offline events and replica merges included), a static footprint, and a witness
   per field for `explain`. These reducers are the intent algebra's kinds (`upsert` LWW, `delta`, insert-once,
   causal `delete`) seen from the read side, so the algebra is what T36a, Q06 and Q07 need anyway.
   `Fold.reduce` stays as the visible escape hatch, reported as unanalysed, as `Permission.custom` is.
5. **Recommendation (section 5):** do nothing to 0.1; in 0.3, write the fold algebra as a design note against
   T36a and spike it on the company example before Q06/Q07; measure effect-qb's type cost on the projector
   declaration before T37 and adopt it there only if it fits the budget; keep JSONLogic as the predicate wire
   format and do not replace it with effect-qb expressions. Evidence that would change this is listed with it.
6. **Cypher and GQL (section 3.7).** The sources are already a subset of the standard graph pattern language
   (GQL and SQL/PGQ share it): fixed-length upward paths labelled by role keys, `-[*]->` answered by the stored
   closure, one shared variable for agreements, `NOT EXISTS` for revocation. The reducers are a restricted
   `RETURN`. Cutting Cypher down the way Acadia cut SQL means keeping exactly what one index probe answers, and
   dropping descendant hops mid-pattern, bounded quantifiers, `WITH` pipelines, `SKIP`, writes and `null`.
   Take the notation as documentation and as a printed form; keep TypeScript as the authoring surface; parse the
   subset later, only for untyped callers (inspect CLI, MCP); take no Cypher engine.

---

## 1. The two sources

### 1.1 effect-qb

**What it is.** "Build typed SQL queries for PostgreSQL, MySQL, and SQLite with Effect. Define tables with Effect
Schemas, compose query plans as values, then render SQL or execute it through an Effect SQL client. … This is a
query builder, not an ORM" (README 1–8, vendored and current). One author (the 2026-11-08 deep dive counted 1,152
of 1,175 commits, `packages/graph-eventstore/docs/history/2026-11-08-effect-native-graphql-stack-deep-dive.md`
§6.2), MIT, 213 stars, pushed 2026-12-12 (GitHub API, 2026-12-13). A companion package, `effect-db`, does schema
pull, diff and migrations.

**The pipeline** (README 156–181): `Table + Column definitions → typed Query plan → dialect Renderer → SQL +
params + projection metadata → dialect Executor → decoded typed rows`.

| Piece | What it does | Where (0.24.1) |
|---|---|---|
| `Table.make`, `Column.*` | Tables from columns that carry SQL type, runtime schema, nullability, defaults; derived select/insert/update schemas | README 202–240 |
| The plan | An immutable value: selection, required and available sources, dialect, and an internal clause AST (`where`, `joins`, `groupBy`, `orderBy`, `recursive`, set operations, conflict, DDL) | `qb:internal/query/ast.ts:262-297` |
| Predicate facts | A type-level formula (`true`/`false`/atom/all/any/not) over atoms (`is-null`, `eq-literal`, `literal-set`, `eq-column`, …) from which the result row's nullability and left-join presence are inferred | `qb:internal/predicate/formula.ts:1-37`, `atom.ts:1-50`, `analysis.ts`; README 1464–1530 |
| Dialects | Root modules are portable; a `Pg.*`, `Sqlite.*` or `Mysql.*` helper narrows a plan to that dialect, and mixing two is a type error | README 183–200, 1948–2021 |
| JSON | `Column.json(schema)` (portable) and `Pg.Column.jsonb(schema)`; typed property paths over the **encoded** shape; `@>` rendered for Postgres | `qb:standard/column.ts:119`, `qb:postgres/column.ts:145`, `qb:internal/dialect-renderers/postgres.ts:1594`; README 1601–1615 |
| CTEs | `Query.with`, `Query.withRecursive` | `qb:standard/internal/dsl.ts:5525-5545`; README 815–858 |
| Escape hatch | `Fragment.expression` (typed custom SQL) | `qb:internal/fragment.ts:76` |
| Renderer, executor | `render(plan) → { sql, params, projections }`; `Executor` runs and decodes, failing on a row that does not satisfy the projection schema | `qb:internal/renderer.ts:42`, `qb:internal/executor.ts:80`; README 1933–1946 |

**Since 0.24.1** (current `CHANGELOG.md`, entries 0.24.2–0.26.1): predicate positions must be Boolean
expressions with compatible dependencies, and table checks row-local (0.25.0, breaking); PostgreSQL JSON Schema
checks derived from a codec's stored shape; transaction isolation with retry on serialization failure;
`insertMany` split under the bind-parameter limit; the Effect peer widened to `>=4.0.0 <5.0.0` (0.25.0; 0.24.2
had narrowed it to `<4.1.0`, which excluded this repository's 4.2.1); type-inference work for `Query.from` and
joins; declarations emitted from every entry point (0.26.0/0.26.1). The deep dive's list of absences at 0.24.1
(no `array_agg`/`json_agg`, no `ARRAY(subquery)`, no `with ordinality`, no `Equal`/`Hash` on the AST, tables only,
no views) is not contradicted by the changelog; whether 0.26.1 still lacks each is **unverified** (no install).

**Type cost, its own numbers** (current README, "Query inference benchmark"): 24 queries over 24 tables, each with
four left joins, a JSON field and a null check, check in 153 ms with 311,785 type instantiations under
`tsgo 7.0.0-dev.20260707.2` (down from 463,399 before 0.26.0). That is about 6 ms and 13,000 instantiations a
query, the same order as one command in this repository's benchmark (4.9 ms per command for the object-literal
registry as modules, 35 ms for today's chained registry in one file at 600 events:
`packages/graph-eventstore/bench/types/RESULTS.md:54-60`). The two are not the same measurement and would need to be
taken together (todo QL04).

**What it is not.** There is no evaluator over JavaScript values (no file in `qb:` interprets a plan; the plan is
rendered or executed against a database). Null handling is the database's three-valued logic with types that
track it, not DR-02's "a comparison with null never matches" (`docs/decisions/README.md`, DR-02). Portability
holds only on the root surface: a `jsonb` column, a GIN containment or an expression index matched by spelling
narrows the plan to Postgres (README 1881–1932).

### 1.2 Acadia

**What it is.** "Acadia allows you to use SQLite and PostgreSQL with precise data types, verified migrations, and
friendly error messages" ([resources README](https://github.com/acadia-engineering/resources/blob/main/README.md)).
A language "very similar to Elm" whose `database module`s define tables and `endpoint`s that compile to typed
client code (acadia-docs overview). Public alpha, announced 2026-08-18 in "Rethinking Database Programming"
(<https://acadia.engineering/blog/rethinking-database-programming>; the post renders client-side and was read
through a mirror and the Hacker News thread, <https://news.ycombinator.com/item?id=49342530>, so its wording is
**unverified**). It is not open source: the site offers "Unregistered", "Personal" and "Server" installations under
a licence FAQ (<https://acadia.engineering/license/faq>, not read; HN commenters describe it as restrictive,
**unverified**). It can therefore be a source of ideas here, never a dependency.

The examples ([acadia-engineering/examples](https://github.com/acadia-engineering/examples): `01-foods`,
`02-origin`, `03-users`) show the whole surface: a table, a sequence, an insert endpoint and a read endpoint
(`01-foods/src/Backend.db`), a custom type as a column (`02-origin`), and two modules where one table's security
token is a `UserID` proved by another module's session table (`03-users/src/database/Users.db`, `Foods.db`).

**The constraints, precisely.**

| # | Constraint | Source |
|---|---|---|
| C1 | **No recursive functions or values in database modules.** "This guarantees two important properties. First, it guarantees that all database queries terminate. … Second, it makes it impossible to write a 1+N query. … You *must* express the idea using `intersect`, `union`, etc." Inspired by Datalog | acadia-docs overview; [`hints/bad-recursion.md`](https://github.com/acadia-engineering/resources/blob/main/hints/bad-recursion.md) |
| C2 | **No `Rows` in the middle of a transaction.** `Transaction.map`, `map2` and `andThen` take a `rowless` type variable: "It is not possible to pass along `Rows` … if `Rows` appears in the middle of a transaction … the entire set would need to be materialized into memory." Rows are produced only at the end (`selectAll`), streamed to the client | acadia-docs: `Transaction.andThen`, `Transaction.map2` |
| C3 | **A closed query algebra.** `Rows`: `map`, `filter`, `limitBy`, `reduce`, `groupBy`, `intersect` (inner join), `diff` (left join, `Maybe` on the right), `exclude` (anti-join), `union` and `xunion` (full outer join, as `Union`/`XUnion` sum types), `select`/`selectMaybe`/`selectAll` | acadia-docs: `Rows` |
| C4 | **Aggregation only through `Reducer`**: `count`, `min`, `max`, `all`, `any`, `mode`, `median`, `percentile`, `constant`, numeric sums in the number modules (`Float64.sum`), combined with `map`…`map9` (an applicative). "This corresponds to *aggregators* in Postgres." `reduce` returns `Maybe` and is `Nothing` only on no rows | acadia-docs: `Reducer`, `Rows.reduce` |
| C5 | **Joins are keyed.** Every combining function takes a key function on each side; there is no theta join and no correlated subquery | acadia-docs: `Rows.intersect`, `diff`, `exclude`, `union` |
| C6 | **Ordered limits only.** `limitBy key n`; "the `OFFSET` feature in SQL makes it very easy to write slow pagination queries … there is simply no way to write these things" | acadia-docs: `Rows`, `Rows.limitBy` |
| C7 | **Whole-program static evaluation.** Functions are inlined; `filter f (filter g rows)` and `filter (\r -> f r && g r) rows` "always produce exactly the same query"; intermediate records and tuples are not allocated; an update policy check that is `True` at compile time costs nothing | acadia-docs: `Rows`, `Table.update` |
| C8 | **A security policy on every table**, `access`/`insert`/`update`/`remove` predicates over a typed token; "there is no way to `access` the rows without going through the security policy". `NotSendable` marks storable values that may never leave the database (`Password.Hash`) | acadia-docs: `Table.access`, `Security.policy`, `Basics.NotSendable` |
| C9 | **Explicit types everywhere**: no implicit casts, exhaustive patterns, no ordering on records (tuples instead), `Maybe` for optional values, `update`/`remove` must match exactly one row | `hints/implicit-casts.md`, `hints/missing-patterns.md`, `hints/comparing-records.md`; acadia-docs: `Table.update`, `Table.remove` |

**What the constraints buy.** Termination (C1). No 1+N queries and no unbounded intermediate materialisation
(C1, C2). A normal form, so equal queries are the same SQL and the compiler, not the author, decides what reaches
the database (C3, C7). Typed joins whose nullability is in the result type (`diff` returns `Maybe`) (C5). Security
that cannot be forgotten (C8). Pagination that stays fast (C6).

**What they give up.** Transitive closure and any recursive query (a tree of comments must be modelled flat, or
processed outside the database: `bad-recursion.md` recommends "a server module"). Arbitrary folds: only reducers.
Ad-hoc SQL features and the database's own schema features (HN's first comment, **unverified** as to weight).
`OFFSET`. Reading rows, then acting on them, inside one transaction except through joins.

**What it does not claim.** Nothing in the documentation mentions incremental or materialised views, change
streams, or provenance. The incrementality discussed in section 3 is a consequence this library would draw from
the same kind of closed algebra, not an Acadia feature.

---

## 2. Where each could apply, module by module

"Static SQL" means the statement's shape is known when the code is written; "runtime SQL" means it is assembled
from data (a filter expression, a declaration) when the program runs. effect-qb's types help only the first.

| Module (today) | effect-qb could… | An Acadia-style constraint could… | Gain | Cost | Type budget |
|---|---|---|---|---|---|
| **Postgres filter compiler** (`packages/graph-eventstore-postgres/src/FilterSql.ts:91-170`: leaf → `tag =`, JSONLogic WHERE, window, ids, `TAG_LINEAGE @>` probe, role-path containment) | render the WHERE from an effect-qb expression tree instead of `Statement` fragments | nothing new: filters already have no recursion and no joins (contract rule 3) | one AST shared with SQLite | the index match depends on the exact spelling `jsonb_set('{}'::jsonb, ARRAY[tag], flat_ids)` (`:22-32`, `Migrate.ts:465`) and on literal payload keys for expression indexes (`:129-134`, `Migrate.ts:491`); effect-qb's portable surface cannot say either, so the compiler would use `Pg`-only and `Fragment.expression` nodes and stay Postgres-specific | none at the type level (runtime SQL); a runtime dependency |
| **SQLite filter compiler** (`packages/graph-eventstore-sqlite/src/FilterSql.ts`; lineage as `EXISTS (SELECT 1 FROM json_each(flat_ids) …)`, `:145`) | as above, with `Sqlite.*` | — | as above | as above | none |
| **Conflict check and `captureContext`** (`graph-eventstore-postgres/src/Read.ts:53-110`, `CaptureContext.ts`; `SELECT COUNT(*), MAX(sequence_number) … WHERE <compiled filter> AND sequence_number > at`, under the advisory lock `Append.ts:86`) | express the count | nothing: it is already "the same WHERE as the read" (rule 3) | little | as the compilers | none |
| **Lineage and closure** (`flat_ids` written at append, `Append.ts:186`; role paths in `backlink_paths`) | nothing: there is no recursive query to write | **already adopted (C1)**: recursion lives in the write path, queries test membership | — | — | — |
| **`query`/`count`** (`Read.ts:141`, `:177`; `Queries.run`, `packages/graph-eventstore/src/Queries.ts:91-101`) | type the row of `SELECT id, tag, payload, …` (static SQL) | — | a typed event row in the store | a second schema of the events table beside `Decode.ts`'s | one table: small |
| **DDL and migrations** (`Migrate.ts`, numbered migrations, MG01) | declare the events table and indexes with `Table.make`, `Index.make`; `effect-db` diffs | — | a declared layout | GIN `jsonb_path_ops` expression indexes, partial payload indexes and `CONCURRENTLY` need custom fragments; the store's migration runner already exists | small |
| **Projector declarations** (`src/projector/Declaration.ts`, shaped "like effect-qb's `TableModel` / `ColumnModel` so the Effect 4 port is a swap", `:1-15`; parsed with `pgsql-parser`, `Parse.ts:1-3`; diffed by `Diff.ts`) | **replace the DDL strings and the parser** with `Table.make`; `Row<"x">` becomes `Table.SelectOf` (history §4.6) | — | typed rows without the generator in `Rows.ts`; the SQLite target C10a gets a renderer | smart tags, PostGIS columns (`Pg.Column.custom`), views and functions stay strings; one-author, pre-1.0 dependency in a package that ships | **the real question**: one `Table.make` per projector table, checked in every model that declares projectors (QL04) |
| **Intent algebra and emission** (`src/projector/Intent.ts:79-153`, `Combine.ts`, `Emit.ts`) | build the batched `INSERT … ON CONFLICT … WHERE excluded.stamp > t.stamp`, `UPDATE … FROM unnest` statements as plans (T37/T38 split pure intents from SQL first) | **the intent kinds are reducers** (section 3.3): LWW = latest by stamp, delta = sum, insert-only = first, causal delete = exclude | one emitter for Postgres and SQLite (C10a) | effect-qb's `unnest`/array parameters and `ON CONFLICT … WHERE` coverage to be checked against `Emit.ts` (**unverified**) | as declarations |
| **Accelerated queries, materialisation** (`Query.accelerate`, Q07: "the SQL accelerator, shadow-read tested"; target-api §3, `docs/architecture/target-api.md:272-278`) | render the accelerator's read | **only possible for an analysable fold**: a `reduce` with a TypeScript step cannot be compiled, so today Q07 needs a hand-written table plus intents per query | the accelerator derived from the fold, not written beside it | the algebra (section 3) | per query: a record of reducers |
| **Relation index** (A07; `authorization.md` §4.4, §5.3 `:633-676`: `relation_edges`, `relation_revocations`, anti-join) | type those two static tables and their three plans | **already a constrained language** (`authorization.md` §5.1, `:384-405`: two fixed ends, one path shape, negation only as revocation, bounded repetition, no aggregation); `Permission.custom` is its visible escape | typed plans on Postgres and SQLite | — | small |
| **Storage-class drivers** (SC05, SC10: a driver offers access paths per leaf; `Query.requireIndexed`; `storage-classes.md:576-581`) | the driver's per-class table and its index declarations | C6 and Acadia's index advice: access paths are explicit and a query that needs one says so | — | — | small |
| **`json-logic-effect`** (`packages/json-logic-effect`: `and`, `or`, `!`, comparisons, `in`, `var`, `src/operators.ts:13`; one semantics in memory, Postgres and SQLite, `src/evaluator.ts:154`, `src/jsonlogic-to-sql.ts:813`, `:843`; typed by the encoded payload, `src/jsonlogic-types.ts:104`) | replace the SQL half with effect-qb JSON path expressions | — | typed paths | the in-memory half stays ours; DR-02's null rule must be re-imposed on SQL's; the predicate stops being plain JSON, which sync selectors and the wire want as data (DR-25) | moves cost from `TypedRulesLogic`'s path types to effect-qb's; not measured |
| **`Query` and `Fold`** (`src/Query.ts:53-77`, `src/Fold.ts:17-91`) | — | **the main opportunity** (section 3): reducers instead of free folds | compile, incrementalise, explain | the escape hatch must stay | a reducer record per query (QL04) |
| **Requirements** (`src/Requirement.ts`; `queries.md` §5) | — | C2 already holds: a requirement reads a pinned query, then decides; `resolve` reads are narrowed (`queries.md:205-208`) | — | — | — |
| **Footprints** (`src/Footprint.ts:1-30`: "A command's filters are functions of its input … the *shape* of each pinned leaf is fixed by the code. `of` finds the shapes by probing") | — | sources as a **template with parameter holes** would make the shape static (section 3.5) | no probing, no missed branches | a second way to write sources, or a change of `sources` | small |
| **`Verify`** (V04 order-independence, `docs/plans/2026-12-11-rebuild-plan.md:568-574`) | — | reducers are order-independent by construction; only `reduce` needs the law | fewer histories to generate | — | — |

**The type budget.** The registry's type cost is the library's scaling limit (`composable-registries.md` §5;
`bench/types/RESULTS.md`). Nothing above touches the registry's own types. The two costs that could grow with a
model are (a) effect-qb tables, once per projector table, and (b) a reducer record per query. Neither is
measured; QL04 adds both to `bench/types` as styles, the way AE01 added the command shapes, before either is
adopted. effect-qb's per-query figure (about 13,000 instantiations, section 1.1) is for queries with four joins
and predicate-fact inference; a projector's write plans have no joins and few predicates, so the figure is an
upper bound for them (**unverified** until measured).

---

## 3. The query-algebra question

### 3.1 What is SQL-shaped and what is graph-shaped

| Question over the DAG | Shape | How it is answered today | In a constrained language |
|---|---|---|---|
| Does X trace to Y (upward, any path) | graph (transitive) | the stored closure: one membership test (`FilterMatch.ts:112-119`) | a source leaf; no recursion |
| Does X reach Y by the path `assignment.package` | graph (labelled path) | the stored paths: containment (`FilterSql.ts:111-118`) | a source leaf |
| Every Z under Y (downward) | graph (inverse transitive) | the `(tag, ancestor)` GIN probe on Postgres; a scan elsewhere | a source leaf |
| An event's parent's payload | one hop | `getById` on the backlink id | a keyed join (C5) along a backlink |
| Grants not revoked | anti-join along a backlink | the relation fold (`authorization.md` §5.3) | `exclude` keyed by the backlink (C5) |
| Count, latest, set, sum per ancestor | group/aggregate | `reduce` in TypeScript | `groupBy` path + reducer (C4) |
| Groups of groups | graph over payload-defined edges, bounded | a bounded repeat over the relation index (A16, boxed) | a bounded chain, declared depth; never general recursion |
| A state machine over an entity's history | a program | `reduce` | the escape hatch |

Two things follow. First, the graph-shaped questions are all *sources*, and the library already answers each with
a stored index rather than a traversal: Datalog's `ancestor` relation, materialised at append and maintained
trivially because the DAG only grows (a child's closure is its parents' closures plus its parents). Acadia's C1
costs nothing here. Second, what remains is SQL-shaped (keyed joins, group, aggregate) or a program. A language
for this library is therefore **a fold algebra over sources**, plus keyed joins along backlinks, with the program
as an escape.

### 3.2 A sketch

In the style of `target-api.md` (nothing here compiles; names illustrative). The fold kit gains reducers; a fold
is a record of them; `reduce` stays.

```ts
const { Query, Filter, Id } = Model.kit(assets)

// Who holds each device now: the latest unreturned issue per device.
export const DeviceHolders = Query.make("DeviceHolders", {
  description: "The current holder of each device.",
  params: {},
  sources: () => Filter.tag("DeviceIssued", "DeviceReturned"),
  fold: (f) =>
    f.groupBy(f.path("DeviceIssued", "device"), {          // group by an ancestor reached by a declared path
      holder: f.latest("DeviceIssued", (e) => e.backlinks.holder)   // max by (occurredAt, id): a semilattice
        .exclude("DeviceReturned", "issue"),                 // drop issues a DeviceReturned backlinks (anti-join, C5)
      issues: f.count("DeviceIssued"),                       // exactly-once by event id
    }),
})
// AnswerOf<typeof DeviceHolders> = ReadonlyMap<Id<"DeviceRegistered">, { holder: Option<Id<"PersonHired">>; issues: number }>

// The single-key form is the same algebra without the group: what requirements read.
export const DeviceHeld = Query.make("DeviceHeld", {
  description: "Whether the issue is still held.",
  params: { issue: Id("DeviceIssued") },
  sources: ({ issue }) => Filter.tag("DeviceReturned").tracesTo(issue, { via: "issue" }),
  fold: (f) => f.exists(),                                   // as today
})

// The escape hatch is unchanged and visible: Model.make reports it as unanalysed.
export const PackageTimeline = Query.make("PackageTimeline", {
  /* … */ fold: (f) => f.reduce(Timeline.empty, Timeline.apply),
})
```

The reducers, each with the property that makes it analysable:

| Reducer | Answer | Algebra | Witness (for `explain`) | SQL (Postgres; SQLite alike) | Intent it maintains (section 3.3) |
|---|---|---|---|---|---|
| `exists(tag?)` | `boolean` | semilattice (or) | one id | `EXISTS` | insert-once |
| `count(tag?)` | `number` | commutative monoid, exactly once per id | the ids | `COUNT(*)` | `delta` keyed by event id |
| `sum(tag, f)` | `number` | as `count` | the ids | `SUM(<payload path>)` | `delta` |
| `min`/`max(tag, f)` | `Option<A>` | semilattice | the id holding it | `MIN`/`MAX` | `upsert` with the value as stamp |
| `latest`/`first(tag, f)` | `Option<A>` | semilattice on `(occurredAt, id)` | the id | `DISTINCT ON … ORDER BY occurred_at DESC, id DESC` (a window on SQLite) | `upsert` LWW / insert-only |
| `set(tag, f)` | `ReadonlySet<A>` | semilattice (union) | ids per element | `GROUP BY` the value | insert-once per element |
| `.exclude(revoker, backlink)` | the reducer over unrevoked events | anti-join; monotone in both inputs because a revoker is causally after what it revokes (rule 1) | the revoker | `NOT EXISTS` with the lineage probe | causal `delete` |
| `groupBy(path, record)` | `ReadonlyMap<Id, R>` | pointwise | per key | `GROUP BY backlink_paths #>> '{…,_id}'` | the key of every intent |
| a record `{ a: r1, b: r2 }` | `{ a; b }` | product (Acadia's `Reducer.map2…`) | per field | one `SELECT` | one row |
| `reduce(init, step)` | `S` | none | all folded ids | — | `restate` or `raw` |

`list(f)` keeps its meaning (ordered by `(occurredAt, id)`), and is order-independent by construction because the
order is part of the answer (`queries.md:39-47`).

### 3.3 Three interpretations of one definition

**In memory (the reference).** Each reducer is an `(empty, add, combine)` triple; the reference engine folds the
sources' events as `Queries.run` does now (`Queries.ts:91-101`), sorted or not: for every reducer above the order
does not matter, which is what "order-independent by construction" means. The reference matcher stays the oracle
for sources (`FilterMatch.ts:159`), the reducer triples become the oracle for folds.

**SQL.** The sources compile as today (one WHERE per store, rule 3); the reducer record compiles to the `SELECT`
list and `GROUP BY` of one statement over the events table, `exclude` to a `NOT EXISTS` along the lineage probe
(the same shape as the relation index's closure-probe plan, `authorization.md:657-668`). Whether that statement
is built with effect-qb or with the stores' own fragments is a secondary choice: the statement is assembled at run
time from the definition's data, so effect-qb's row inference does not apply, and its value is one AST and two
renderers; the stores' fragments already exist and already match the indexes by spelling. This is the
accelerator Q07 wants, **derived from the fold** rather than written beside it, and still shadow-read tested
against the reference.

**Incremental.** The log is append-only and an event never changes (erasure changes no id and no fold,
`queries.md:52-53`), so a query is a fold over a growing set. Every reducer above is either a join-semilattice
(`exists`, `min`, `max`, `latest`, `first`, `set`) or a commutative monoid applied once per event id (`count`,
`sum`; content addressing gives the id set). For both, `state(S ∪ {e}) = add(state(S), e)` whatever the arrival
order, so a late offline event with an earlier `occurredAt`, a duplicate delivery, or two replicas merging all
give the same state: these are state-based CRDTs (**from memory**: Shapiro et al., 2011). A general `reduce` over
`(occurredAt, id)` is not: a late event in the past forces a refold from its stamp. That is the incrementality
bug the pg_trickle experiments found in hand-written projectors ("ingestion-order-dependent sequence numbers,
dropped late-synced GPS", `packages/graph-eventstore/docs/history/2026-08-20-pg-trickle-ts-api-design.md:37-40`).

The incremental state of a reducer is exactly what the intent algebra writes (`src/projector/Intent.ts:79-153`;
combine rules `Combine.ts:1-30`): `latest` is an LWW `upsert` with the stamp, `count`/`sum` a `delta` applied
once per event, `first`/`exists` an insert-only upsert, `exclude` a causal `delete`. So **a projector is the
reducer record kept warm in a table, and its handlers need not be written**: `Fold.rows(handlers)` becomes, for
an analysable fold, `rows` derived from the record, and T36a's "creating-event rule" (`rebuild-plan.md:1422-1425`)
is the condition under which `groupBy` keys exist before their first non-creating intent. Fold-state caches
(Q06, "cache fold states, never answers", `2026-10-28-read-side-without-postgres-and-plan-algebra.md:40-44`) are
the same states held in memory or a key-value store.

**Tracing backing events.** Each reducer has a witness (table above), so `Queries.explain` (`queries.md:74`) can
say which events produced each field, not only which events were folded: the `holder` came from issue `e17`, and
`e21` revoked `e12`. For `reduce` it can only list everything folded.

### 3.4 Which Acadia constraints to adopt

| Acadia | Adopt here? | As what |
|---|---|---|
| C1 no recursion | **Yes, already** | closure and paths at append; bounded chains for nested groups only (`authorization.md` §5.1 item 4) |
| C2 no rows mid-transaction | **Yes, already** | requirements read pinned queries then decide (`queries.md` §5); reactions emit, never read-then-loop (§8) |
| C3/C4 a closed algebra with reducers | **Yes, for folds** | the reducer record of 3.2, with `reduce` as the escape |
| C5 keyed joins only | **Yes** | joins only along backlinks (`exclude`, `groupBy` a path, a parent's field) |
| C6 ordered limits | **Yes** | `list` is ordered by `(occurredAt, id)`; a `limitBy` takes a key, never an offset (a later todo, with U03) |
| C7 static normal form | **Partly** | sources and reducers are data, so equal definitions compare equal and fingerprint (`queries.md` §10); no whole-program inlining of TypeScript |
| C8 mandatory policy | **Yes, at the surface** | an exposed query is restricted by the access policy (A09); nothing exposed by default (DR-10) |
| C9 explicit types, `Maybe` | **Yes** | `Option` for empty reducers (Acadia's `reduce` → `Maybe`); DR-02 for missing fields |
| A separate language and compiler | **No** | TypeScript definitions over the registry; a second language would double the tooling and lose the type checker the registry relies on |
| Tables as the source of truth | **No** | the log is; tables are derived |
| `update`/`remove` of exactly one row | **No** | there are no updates; facts are appended |

### 3.5 What becomes analysable

- **Footprints without probing.** Today `Footprint.of` runs the command's pipeline on generated inputs because
  `sources` is an opaque function of the parameters (`Footprint.ts:5-20`). If `sources` may be given as a filter
  *template* whose ids are parameter slots (`Filter.tag("DeviceReturned").tracesTo(Param("issue"), { via:
  "issue" })`), the watch shape is read from the template. The function form stays and keeps the probe. This is
  independent of reducers and the cheapest win.
- **Order-independence.** V04 (`packages/graph-eventstore-testing/src/laws/OrderIndependence.ts:479`) already reports `exists`, `count` and `list` "by
  construction, not run"; every reducer joins that list, and only `reduce` is generated against.
- **Incrementality and acceleration.** Section 3.3.
- **Rules.** A rule over a reducer answer is a predicate over a semilattice state; whether such a rule "holds
  under merge" is then a property of the predicate's monotonicity, which `Verify` could check symbolically before
  sampling (**an idea, unexamined**; V10's prover spike is the place to test it).

### 3.6 What it costs

- **Expressiveness.** Anything order-dependent stays a `reduce` (a timeline, a state machine with transitions
  that depend on the previous state). How many of the example's and RouteLab's folds fit the reducers is the
  evidence that decides; the read-model survey counted 18 of 31 RouteLab read models as "per-event incremental
  (LWW / append / counter)" and 12 as "bounded recompute of a key"
  (`packages/graph-eventstore/docs/history/2026-10-11-read-model-portability.md:13-16`), which suggests a majority (**unverified** for queries, which
  are not those read models).
- **API surface.** About eight reducer names in the fold kit, and `exclude`, `groupBy`, `path`. The root budget
  is about 40 names (DR-71); these live on the kit, not the root.
- **Types.** A reducer record is a mapped type per query (QL04).

### 3.7 Cypher and GQL: are we converging on the same thing?

Added on 2026-12-13 at the owner's question. The question is whether the sources and reducers above are a graph
query language in disguise, whether that language is a standard, and whether Cypher can be cut down the way
Acadia cut down SQL.

**The standards** (from memory unless cited; **unverified**). Cypher began as Neo4j's language, and its grammar
was published as openCypher. Its pattern syntax, `(a:Label)-[:REL]->(b)`, became the Graph Pattern Matching
Language that two ISO standards share: **GQL** (ISO/IEC 39075:2024), a standalone graph query language, and
**SQL/PGQ** (ISO/IEC 9075-16:2023; this number is cited by
<https://neon.com/postgresql/postgresql-19/sql-pgq-graph-queries.md>), which puts `MATCH` patterns inside SQL as
`GRAPH_TABLE`. So the *pattern* is the standard part. `RETURN`, `WITH` and the write clauses differ between
Cypher and GQL.

**Postgres made the same cut, then withdrew it.** PostgreSQL 19's beta carried SQL/PGQ: a property graph was
declared as a read-only view over tables, and `GRAPH_TABLE (g MATCH … COLUMNS …)` compiled to joins. Its first
cut had "no variable-length paths … no quantified path patterns … fixed depth only", with recursive CTEs left for
transitive closure. On 2026-09-07 it was reverted from 19, so it can return in 20 at the earliest (same source,
which links commit `b1f106c8`; the PostgreSQL 19 docs page `queries-graph.html` now returns "Page not found").
That first cut was a constrained pattern language for the same reason as Acadia's C1: fixed-length patterns are
joins, while unbounded ones are recursion.

**codemix's graph** (`@codemix/graph` 0.3.0, MIT, last published 2026-04-10, `npm view`; vendored in RouteLab's
`.repos/code-mix-graph`, commit `fcd1d32`) is an in-memory property graph. Cypher is parsed by a PEG grammar
(`packages/graph/src/grammar.peggy`) into a Gremlin-style step plan (`astToSteps.ts`, 3,350 lines; `Steps.ts`,
7,503 lines). Its feature list is close to full read-and-write Cypher: `MATCH`, `WHERE`, `WITH`, `UNWIND`,
`UNION`, `CREATE`, `MERGE`, `SET`, `DELETE`, quantified path patterns, shortest path, `REDUCE` and procedures
(`README.md`, "Supported Cypher Features"). It evaluates a variable-length edge as a `RepeatStep` at query time
(`astToSteps.ts:1700-1760`), with a default maximum depth of 100 for shortest paths (`:1267`). A Cypher query is
a string, so its results are untyped. Only its separate Gremlin-style `GraphTraversal` API is typed by the schema
(`README.md`, "Type-safe Gremlin-style traversals"). It is a good reference interpreter for Cypher. It is not a
model for this library, because it keeps every part that this study removes: recursion at query time, mutations,
arbitrary pipelines, and untyped strings.

**The event DAG as a property graph.** Nodes are events, labelled by tag. Edges are backlinks, labelled by role
key, always pointing from the newer event to the older. Node properties are the payload. Edges carry no
properties, and the graph only grows and has no cycles. Under that reading, **today's sources already are
Cypher patterns**, in one restricted shape:

| This library (`examples/company/src/Company.ts`) | Cypher / GQL pattern |
|---|---|
| `Filter.tag("PackageScanned").tracesTo(pkg, { via: "assignment.package" })` (`:107`) | `MATCH (e:PackageScanned)-[:assignment]->(:PackageAssigned)-[:package]->(p:PackageRegistered {id: $pkg}) RETURN e` |
| `.tracesTo(depot, { via: "about.shift.courier.depot" })` (`:186`) | a fixed four-hop pattern with edge labels `about`, `shift`, `courier`, `depot` |
| `.tracesTo(x, { anyRole: "AccountOpened" })` | `MATCH (e:Tag)-[*]->(a:AccountOpened {id: $x})`: an unbounded quantifier |
| a union backlink (`about: ["PackageRegistered", "PackageScanned"]`) | a label disjunction, `(:PackageRegistered|PackageScanned)` |
| `Filter.or(leaf, leaf)` | `UNION` of single-node results, not a join |
| a path agreement, `agree: (path, same) => [same(path.assignment.courier, path.shift.courier)]` (target-api §1) | one shared variable in two legs: `(e)-[:assignment]->()-[:courier]->(c), (e)-[:shift]->()-[:courier]->(c)` |
| a relation grant with two legs (`authorization.md` §5.3) | `(g:Grant)-[:team]->()-[:depot]->(d {id:$D}), (g)-[:person]->(p {id:$P})` |
| revocation, and `CasesAboutScan` + `openCases` (`:161-178`) | `WHERE NOT EXISTS { (:CaseResolved)-[:case]->(c) }` |
| the reducers of 3.2 | `RETURN` with aggregation: `count(*)`, `collect(…)`, `min`/`max`, grouping by the non-aggregated keys |

So yes, the design is converging on a **subset of GQL's pattern language plus a restricted `RETURN`**. That
subset is answerable without recursion at query time, because the closure and the role paths are stored at
append (3.1).

**Cypher cut down the way Acadia cut down SQL.** The constraints follow from what the stores can answer with one
index probe and from Acadia's C1–C9:

| Keep | Why it is cheap here |
|---|---|
| One **anchor** node bound by an id parameter, and one **selected** node with a literal label (or a label disjunction) | a `(tag, ancestor)` probe (`FilterSql.ts:42-47`) |
| Edges in **one direction**, towards ancestors, labelled with role keys, fixed length (`-[:a]->()-[:b]->`) | a containment test on `backlink_paths` (`FilterSql.ts:111-118`) |
| `-[*]->` with no labels and no bounds, only between the selected node and the anchor | membership in the stored closure; it is not a traversal |
| One **shared variable** between two upward legs from the selected node (agreement, grant legs) | two path reads on the same row |
| `NOT EXISTS { (:Revoker)-[:role]->(x) }` with exactly one edge from a child to the selected node | an anti-join along a backlink (Acadia's `exclude`) |
| `WHERE` on the selected node's properties | the payload predicate (JSONLogic, DR-02's null rule) |
| `RETURN` restricted to the reducers, grouping only by an anchor reached by a path | 3.2's table |
| `ORDER BY … LIMIT` with an order on `(occurredAt, id)` or a key | Acadia's C6 |

| Drop | Why |
|---|---|
| `<-` (descendant) hops in the middle of a pattern, cycles, and comma patterns without a shared variable | a join of unbounded fan-out (1+N), and a Cartesian product |
| Bounded `{n,m}` and quantified path patterns with inline `WHERE` | they need recursion at query time. The one exception is the declared-depth chain of nested groups (`authorization.md` §5.1 item 4, A16) |
| `shortestPath`, path variables, returning paths | a search, and there is only one path for each role key anyway |
| `WITH` pipelines, `UNWIND`, several `MATCH` clauses chained on bindings | rows in the middle of a query (Acadia's C2) |
| `OPTIONAL MATCH` | becomes an `Option` reducer (Acadia's `diff`) |
| `SKIP` | Acadia's C6 |
| `CREATE`, `MERGE`, `SET`, `DELETE` | writes are commands. The log is append-only |
| `REDUCE`, list comprehensions, `CASE` over aggregates | the `reduce` escape hatch, reported as unanalysed |
| Cypher's `null` and three-valued logic | DR-02 |

**What to take from Cypher, and what not.**

- **Take the notation as the documented meaning.** A role path *is* a fixed-length GQL path pattern. Writing
  each source in pattern notation in `queries.md`, in `Queries.explain`, and in the MCP tool descriptions the Api
  generates gives readers, analysts and LLM agents a standard notation they already know. This is a printer from
  the definition's data, about a day's work (QL07).
- **Keep authoring in TypeScript.** The typed builder is what checks `via` against the registry (`PathsTo`,
  `Filter.ts:63-87`) and what types the fold's events. A Cypher string would have to be parsed in the type system
  to keep those types. That costs instantiations, which are the library's scaling limit (section 2), and codemix
  shows the alternative: untyped strings beside a separate typed API.
- **Parse the constrained subset only for callers without types.** Such callers are the inspect CLI (DX01),
  ad-hoc questions over MCP, and the docs site. They would get a small grammar for the "keep" table (not
  codemix's full grammar, though its MIT `grammar.peggy` is a reference), checked against the registry at run
  time and compiled to the same filter expression and reducers. A query outside the subset is refused with the
  rule it breaks, the way Acadia's hints explain its refusals. This is later, on demand (QL08).
- **Do not take a Cypher engine.** Neither codemix, a graph database, nor Postgres SQL/PGQ (absent from 19) is
  needed: the stored closure answers every pattern in the "keep" table, as `authorization.md` §4.3 already
  concluded for graph engines.

---

## 4. Options

| | A. effect-qb under the SQL stores only | B. Replace JSONLogic | C. A constrained fold algebra (section 3) | D. Do nothing yet |
|---|---|---|---|---|
| **What** | effect-qb renders the stores' SQL (filters, conflict check, reads, DDL) and, in 0.3, projector tables and emission | payload predicates as effect-qb JSON path expressions (B1) or as our own typed predicate AST with a JSON form (B2) | reducers in the fold kit, sources as templates, the accelerator and projector intents derived from them; `reduce` as the escape | keep `Query` = filter + free fold through 0.1 and 0.2 |
| **Gain** | one SQL AST; typed rows where SQL is static; an SQLite emitter for C10a; `effect-db` diffs | B1: typed paths shared with SQL. B2: a nicer surface than `{ ">": [{ var }, 20] }` | in-memory, SQL and incremental answers from one definition; static footprints; order-independence and explain per field; projectors without handlers | nothing to build; 0.1 is unaffected |
| **Cost** | runtime SQL gains no types; index spelling forces `Pg`-only and custom fragments; a one-author pre-1.0 dependency in every store package | B1: no in-memory engine (the matcher stays ours), SQL null semantics against DR-02, the predicate no longer plain JSON for sync selectors (DR-25). B2: rewrite of a working package for syntax | a design note, a spike, and the reducers in three engines; a second sources form | Q07 accelerators and Q08 projectors are written by hand, beside each fold, as today's plan has them |
| **Type budget** | small for the stores; per projector table for 0.3 (unmeasured) | B1 unmeasured; B2 neutral | a reducer record per query (unmeasured) | none |
| **Risk** | dependency drift (0.24.2 excluded Effect 4.1+ for a month) | semantic drift between engines, which DR-02 settled | the algebra misses common folds and everything stays `reduce` | Q07/Q08 build a mechanism the algebra would later replace |
| **When it could land** | projector part with T37/T38 (0.3); stores: never on its own | B2 later, on evidence | design note with T36a, spike before Q06/Q07 (0.3) | — |

---

## 5. Recommendation

*Kept apart from the study above. Items 1–4 were accepted by the owner on 2026-12-13 (DR-74); item 5 was added the same day with section 3.7 and is recommended, not yet decided.*

1. **0.1: nothing changes.** The milestone's query design is accepted (DR-07) and built (Q02–Q05). No option needs
   anything from it.
2. **0.3: option C, staged.** Write the fold algebra as a design note against T36a (the intent algebra it reads
   from the other side), measure its type cost (QL04), spike it on `examples/company` (QL02), and only then build
   Q06/Q07 on it (QL03). Ship the source templates earlier if footprint probing proves brittle (QL05).
3. **effect-qb for projector tables only, after measuring.** Take option A's 0.3 half (declarations and
   emission, as the 2026-10-15 findings §4.6 planned) if QL04 shows it within the budget; do not move the stores'
   runtime SQL onto it.
4. **Keep JSONLogic.** It is the predicate's wire form and its three engines agree by test (T25). Revisit B2 only
   if authors find the surface the main obstacle.
5. **GQL pattern notation as the printed form, no Cypher engine** (section 3.7): print each query's sources as a
   pattern (QL07), and parse the constrained subset only when an untyped caller needs it (QL08).

**What would change it.**

- If fewer than about half of the example's and a RouteLab sample's folds fit the reducers (QL02 counts them), C
  is not worth its surface: fall back to D and hand-written accelerators.
- If a reducer record costs more than a command's worth of instantiations per query in `bench/types`, reconsider
  the record form (for example, a builder) before adopting it.
- If effect-qb's projector tables cost more than the registry they hang off, or effect-qb narrows its Effect peer
  again, keep the DDL strings and `pgsql-parser` (today's path).
- If placement (P01) or storage classes need a query planner across units, the plan algebra of
  `2026-10-28-read-side-without-postgres-and-plan-algebra.md` §5 becomes the frame, and the reducers become its
  `Load` nodes rather than a standalone layer.

---

## 6. Todos

In the plan's brief format (`docs/plans/2026-12-11-rebuild-plan.md`, "For every todo"). DR-74 is decided, and
the owner pulled the batch forward on 2026-12-13: it starts now, ahead of 0.1's close, with the 0.3 todos it needs
(T36a, Q06, T37, T38). The plan lists QL01–QL07 under 0.3 as "pulled forward". Two changes from the bodies
below: QL01 no longer waits for T36a (the note is written beside it, and T36a reads it), and QL03 is split into
**QL03a** (memory and SQL, after QL02 and QL04) and **QL03b** (incremental states, fold caches and witnesses, after
QL03a, T36a and Q06). QL08 stays later.

#### QL01. Design note: reducers as the analysable fold

- **Milestone** 0.3 · **size** M · **depends on** T36a; DR-74 · **detail** this study §3
- **Goal:** the reducer set, its laws (semilattice or exactly-once monoid per reducer), its SQL per store, its
  intent per reducer, the witness per reducer, the `Option` rule for empty reducers, and how `groupBy` keys meet
  T36a's creating-event rule. States which of `Fold`'s kinds and `rows(handlers)` it replaces.
- **Done when:** the note is accepted, and `queries.md`'s fold table lists the reducers with their columns.

#### QL02. Spike: the company example's folds as reducers

- **Milestone** 0.3 · **size** S · **depends on** QL01 · **detail** this study §3.2, §3.6
- **Goal:** rewrite every query fold in `examples/company/src/Company.ts` (and, in RouteLab's repository, a sample
  of `packages/commands/src/lineage.ts`'s folds, `queries.md` §12) as reducers where possible; count what stays
  `reduce`; run each reducer form against the current fold on generated histories (V01) on memory.
- **Done when:** a table of folds × "fits / escape" with reasons, and equal answers on 500 histories per fold.

#### QL03. Reducers in the fold kit, three engines

- **Milestone** 0.3 · **size** L · **depends on** QL02, Q06 · **detail** QL01's note
- **Goal:** the reducers in `FoldKit` (`src/Fold.ts`), the in-memory triples, the SQL on Postgres and SQLite
  (the accelerator of Q07 derived from the fold), the intents for Q08; `Model.make` reports a `reduce` as
  unanalysed; V04 reports reducers by construction; `Queries.explain` gives witnesses per field.
- **Done when:** the conformance suite answers each reducer equally on the three stores and by incremental
  maintenance under every arrival order V02 generates (including late events with earlier `occurredAt`).

#### QL04. Type cost of reducer records and effect-qb tables

- **Milestone** 0.3 · **size** S · **depends on** — · **detail** this study §2 "The type budget"
- **Goal:** add two styles to `packages/graph-eventstore/bench/types`: each domain's queries with reducer-record
  folds, and each projector table as an effect-qb `Table.make` at its then-current release; run under `tsgo` as AE01
  does.
- **Done when:** `RESULTS.md` has both rows at 100, 300 and 600 events, with a sentence on whether each fits.

#### QL05. Sources as templates: footprints without probing

- **Milestone** later · **size** M · **depends on** P03 · **detail** this study §3.5
- **Goal:** `sources` may be a filter expression whose ids are parameter slots; `Footprint.of` reads its shape
  without running the command; the function form keeps the probe.
- **Done when:** a query defined by a template has the same footprint as its function form, with zero probes, in
  the footprint tests.

#### QL06. effect-qb for projector declarations and emission (conditional)

- **Milestone** 0.3 · **size** L · **depends on** QL04, T37, T38; DR-74 · **detail** `2026-10-15-sharded-projectors-and-projector-api-findings.md` §4.6
- **Goal:** `.table(Table.make(…))` beside the DDL-string form; `Row<"x">` as `Table.SelectOf`; the emitter's
  statements as effect-qb plans rendered for Postgres and SQLite (C10a). Smart tags, PostGIS columns, views and
  functions stay on the string path.
- **Done when:** one projector family runs on both stores from one declaration, its type cost is within QL04's
  figure, and `pgsql-parser` is only loaded for the string path.

#### QL07. Sources printed as GQL patterns

- **Milestone** 0.3 · **size** S · **depends on** QL01 · **detail** this study §3.7
- **Goal:** `Query.describe(q)` prints a query's sources as GQL/Cypher pattern text and its fold as a `RETURN`
  with reducers (`reduce` printed as an opaque call); the Api puts it in each exposed query's MCP and OpenAPI
  description, and `queries.md` uses the notation.
- **Done when:** every query in `examples/company` prints a pattern that a Cypher reader would accept as meaning
  the same events, checked by a snapshot test.

#### QL08. A parser for the constrained pattern subset (on demand)

- **Milestone** later · **size** M · **depends on** QL03, QL07, DX01 · **detail** this study §3.7, the "keep" and "drop" tables
- **Goal:** parse the subset at run time, check it against the registry, and compile it to the same filter
  expression and reducers; refuse anything in the "drop" table with the rule it breaks.
- **Done when:** QL07's printed form parses back to an equal definition for every company query, and each "drop"
  row has a refusal test.

---

## 7. Sources

**This repository** (commit `e966486`): `README.md`; `docs/architecture/queries.md`, `target-api.md`,
`authorization.md`, `storage-classes.md`, `dynamic-placement.md`, `composable-registries.md`,
`api-ergonomics.md`; `docs/decisions/README.md`, `2026-12-contract-rules.md`; `docs/plans/2026-12-11-rebuild-plan.md`;
`packages/graph-eventstore/src/{Filter,FilterLeaves,FilterMatch,Fold,Query,Queries,Footprint,Requirement}.ts`,
`src/projector/{Intent,Combine,Declaration,Parse,Diff,Emit}.ts`; `packages/graph-eventstore-postgres/src/{FilterSql,Read,Append,Migrate,CaptureContext}.ts`;
`packages/graph-eventstore-sqlite/src/FilterSql.ts`; `packages/json-logic-effect/`; `packages/graph-eventstore/bench/types/RESULTS.md`;
history: `2026-10-28-read-side-without-postgres-and-plan-algebra.md`, `2026-10-15-sharded-projectors-and-projector-api-findings.md`
(§4.6, §5, §8), `2026-10-11-read-model-portability.md`, `2026-08-20-pg-trickle-ts-api-design.md`,
`2026-11-08-effect-native-graphql-stack-deep-dive.md` (§6).

**Cypher and GQL (§3.7):** `@codemix/graph` 0.3.0 (`npm view`, 2026-12-13), vendored at RouteLab's
`.repos/code-mix-graph` (commit `fcd1d32`): `README.md`, `packages/graph/src/{AST,astToSteps}.ts`; PostgreSQL 19's
SQL/PGQ and its revert, from <https://neon.com/postgresql/postgresql-19/sql-pgq-graph-queries.md> (2026-09-08) and
<https://www.postgresql.org/docs/19/queries-graph.html> (now "Page not found"). GQL's and openCypher's history
from memory (**unverified**).

**effect-qb:** vendored 0.24.1 at RouteLab's `.repos/effect-qb` (read only); npm `effect-qb` 0.26.1
(`npm view`, 2026-12-13); <https://github.com/relsunkaev/effect-qb> (`README.md`, `CHANGELOG.md` at `main`,
2026-12-13).

**Acadia:** <https://github.com/acadia-engineering/examples> (`README.md`, `01-foods`, `02-origin`, `03-users`);
<https://github.com/acadia-engineering/resources> (`README.md`, `hints/*.md`); the API documentation and overview
the site serves (URLs in the header); <https://acadia.engineering/blog/rethinking-database-programming> and
<https://news.ycombinator.com/item?id=49342530> (through a mirror; **unverified**).
