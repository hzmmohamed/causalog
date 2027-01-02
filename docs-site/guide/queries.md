---
title: "4. Queries"
---

# 4. Queries

A query answers from the events its sources select. Its sources are computed from its parameters: a lineage
(`tracesTo(id, { via })`, a walk over the backlinks, typed by the registry), one tag or several
(`Filter.tag("BookLoaned", "BookReturned")`), a payload condition (`.where({ field: value })`, or a comparison:
`.where({ weight: { gt: 20 } })`), a window on `occurredAt` (`.within({ from, to })`), or a combination
(`Filter.or`, `Filter.and`). There is no join table and no
projection to keep up to date: the DAG is the index.

<<< @/../examples/getting-started/src/queries.ts

`tracesTo` takes one id. Several are named by what they mean, with the same path: `tracesToAll(ids, { via })`
selects the events that trace to every one of them, and `tracesToAny(ids, { via })` those that trace to one of them.
`Filter.tag("BookLoaned").tracesToAny([book1, book2], { via: "book" })` selects the loans of either book. It is
`Filter.or` of one `tracesTo` per id, and every store reads it as that `or`: a command that read through it
conflicts with a later loan of one of those books, not of another. A query's parameter that is a list of ids goes
in `tracesToAll`.

The fold says what the answer is: `list` maps each event, `exists` answers whether any event matched. Both are
order-independent by construction, so two replicas that hold the same events give the same answer whatever order
the events arrived in. `bound` declares the most events the query may fold; `Model.make` warns about a query
that has neither a bound nor a materialisation policy (`QueryUnbounded`). The rest of the fold kit (`count`, `sum`,
`min` and `max`, `latest` and `first`, `set`, `exclude`, `groupBy`), the template detected from a query's sources, and
`Query.toCypher` are on [Reducers and query patterns](./query-language).

## Running them

`Queries.run(query, params)` answers with the fold's `value` and the `position` it read up to. It checks the
parameters against the query's `params` first: one that does not fit fails with `InputInvalid`, naming the query
and the parameter. With `{ after: token }` it answers only once the store holds a command's events; a command's
result is such a token, and so is an answer. `{ upTo: token }` answers as of a token's position instead of the
store's head: an earlier answer, a command's result, or `{ position }` for a position held on its own:

<<< @/../examples/getting-started/test/queries.test.ts#run

### Bounds and materialisation policies

A query with `bound: { events: n }` and no materialisation policy is refused beyond its bound: when its sources
select more than `n` events up to the frontier, `Queries.run` fails with `QueryBoundExceeded` (its `query` and
`bound`; HTTP 422 from an `Api`) instead of answering. The count is the events the sources select, not every event in
the store, and it holds whichever engine answers: the fold in process, the store's SQL for a reducer (Postgres,
SQLite), and a fold cache reading from scratch. Only an answer that reads no history is exempt: a cache entry
advanced with the events after its frontier, and a warm table. `Queries.watch` is not
refused. `n` is a whole number of events; `Query.make` throws on any other.

A policy, `materialize` in `Query.make`, lifts the bound and says how the answer is kept:

- `materialize: Materialize.lazy()` keeps nothing ahead of a read; a fold cache in context
  (`Queries.FoldCache.layerMemory()`) keeps the fold's state between reads.
- `materialize: Materialize.alwaysWarm()` asks for the query's warm table (a reducer fold's state in Postgres
  tables) to be kept up to date for as long as the host runs.
- `materialize: Materialize.warmOnActivity({ idle: "15 minutes" })` asks for the warm table to be kept from the
  query's first read until `idle` passes with no read (15 minutes when left out).

A host keeps the warm tables with `Warm.layer(model, { schema })` from `@causalog/projection-postgres`: given to
`Queries.run`, it runs a projector for each of the model's `alwaysWarm` queries (for as long as the layer runs) and
`warmOnActivity` queries (started by the query's first read and stopped when `idle` passes with no read), keeps their tables in `schema`, and answers a query from its table when the table is at the frontier asked for.
While a table catches up, and without the layer, the query's other engines answer it, as they do a `lazy` one. A fold
with no warm table (a `list` of a function, a `reduce`) keeps none, and the layer logs a warning naming it. The policy
is part of the query's fingerprint, so changing it shows in the deployment manifest (`Deployment.diff`): a query whose
fold, sources or policy's kind change (a new `idle` does not count) gets a new warm table, which its projector fills
from the start. The old table and its checkpoint stay in the schema, unread: `Warm.leftovers(model, { schema })`
lists each old generation (its projector and its tables) and changes nothing, and `Warm.drop(leftover, { schema })`
drops one (its tables, its checkpoint and its setup record), once no process runs the model that kept it.

The layer holds a lease per projector, so it is for a process that stays up. A function host keeps its `alwaysWarm`
queries with a drain instead: `Warm.projectors(model, { schema })` gives each one's projector as a unit the drain
steps (`Drain.run` of `@causalog/projection-hosting`), with the tier of its policy's freshness (1 second or less is
`INTERACTIVE`, the default 5 seconds `NEAR`). Its tables are the layer's on the same schema, so a process with the
layer takes them over as they are. At deploy, `Backfill.run` sets them up and fills them (below, in
[Deploying](./deploying.md#the-projectors)).

Both warm policies take a freshness requirement, how far behind the store's head the warm table may fall:
`Materialize.alwaysWarm({ freshness: "2 seconds" })`, `warmOnActivity({ freshness: "2 seconds" })`, 5 seconds when
left out. `Warm.health(model)`, under the layer, gives each warm query its lag (the time since the oldest event its
table has not taken was appended, 0 at the head), its requirement, their ratio and a health: `ok` up to 1×, `late`
above 1×, `stale` above 3×. The layer sets the same reading as the gauges `causalog_query_lag_ratio` and
`causalog_query_health` (0, 1 or 2), tagged `query`. A `warmOnActivity` query reads 0 while nothing keeps it (before
its first read, and after `idle`), and its table's true lag while a read restarts it. The lag runs from each
event's first append, so a device that syncs after a time offline makes its events read as old as they are until
their projector takes them. A given requirement is part of the fingerprint, so setting one
gives the query a new warm table; a policy given none keeps its fingerprint.

### A declared projector's tables as a query

A fold is the reference answer: the events, folded. A projector you declare yourself (`Builder.Projector.for`, its
tables written by its handlers) holds answers no fold gives, and `Projector.query(projector, name, { params, read })`
from `@causalog/projection-postgres` reads its tables as a query. `read` takes the parameters and returns an `Effect`
that reads the tables with the `SqlClient` (from `effect/sql`). The query goes in the model like any other, and
`Warm.layer(model, { schema })` keeps its projector, under the projector's own id and in its own schema, one run for
all the queries over it. Its policy is `Materialize.alwaysWarm()` unless `materialize` says
`Materialize.warmOnActivity({ idle })`, and its `freshness` is the query's requirement in `Warm.health`.

```text
const OpenLoansOf = Projector.query(loans, "OpenLoansOf", {
  description: "The open loans of a book.",
  params: { book: Id("BookAdded") },
  read: ({ book }) =>
    Effect.flatMap(SqlClient.SqlClient, (sql) => sql`SELECT id FROM lending.open_loans WHERE book_id = ${book}`),
  materialize: Materialize.alwaysWarm({ freshness: "2 seconds" }),
})
const Lending = Model.make("Lending", { events: library, commands: [], queries: [OpenLoansOf] })

// Under Warm.layer(Lending, { schema: "lending" }): the rows at the projector's checkpoint.
Queries.run(OpenLoansOf, { book })
```

Here `loans` is the projector (`Builder.Projector.for(library)…build()`) that writes `lending.open_loans`, one row
per loan, deleted by its return; the reference's `Projector.query` has the whole module, checked.

The answer's `position` is the projector's checkpoint: the point up to which its tables include every event, which
is behind the head while the projector catches up. So a read-your-writes token past the checkpoint
(`{ after: result }`) fails with `PositionAhead` instead of being answered from tables that do not include it yet.
That token is one this store issued, behind its head, and it is the one case of `PositionAhead` a retry resolves:
retry once the projector has caught up. A token past the head itself was never issued by this store, and a retry
gives the same answer. Without the layer `Queries.run` fails with `QueryUnserved` (its `query`):
there is no fold to answer otherwise. Such a query takes no `upTo` and no `explain`, and `Queries.watch` does not take
it. Its fingerprint covers the projector's declaration (its schema, tables, events and version), so adding a column
is a changed query in `Deployment.diff`; the read function is a function and is not hashed.

### A query's own SQL, and the shadow read

On Postgres and SQLite a reducer fold (`count`, `set`, `groupBy` and the rest) is answered by one SQL statement the
store writes for it. A `list` or `reduce` fold is a function, so the store cannot: by default its sources' events are
read and folded in process. Such a query can bring its own SQL with `accelerate: Accelerate.sql((ctx) => …)` in
`Query.make`. The function returns an `Effect` that reads the store's `SqlClient` (from `effect/sql`), and `ctx`
gives it the store's `dialect` (`"postgres"` or `"sqlite"`), its events `table`, the run's `params`, the frontier
`upTo` and its sequence number `upToSequence` (bind it as `sequence_number <= ?`). `Queries.run` calls it on a SQL store, unless a fold cache is provided: the cache then keeps the fold's
state and answers. On the memory store, and with `{ explain: true }`, the fold answers instead. A reducer fold takes no accelerator: `Query.make` throws on one.

The accelerator has to give exactly the fold's answer, the same values in the same order, and only a test can show
that it does. `Effect.provide(Queries.shadow())` turns on the shadow read. `run` then answers twice, once by its engine
(the store's SQL for a reducer, the query's accelerator, a fold cache or a warm table) and once by the reference fold
at the same frontier. It dies with `ShadowReadDiffered` (its `query`, `engine`, `answer` and `reference`) when
the two are not equal. The shadow read is for tests. It reads every answer twice, so it is never on unless a layer
asks for it, and in production `run` trusts its engine.

## Watching them

`Queries.watch(query, params)` is a stream of answers: the answer at the store's head, then one each time the
store holds new events the sources select, the query folded again up to them. An append the sources do not select
emits nothing, and neither does one that leaves the answer as it was: two answers in a row are never equal.

<<< @/../examples/getting-started/test/queries.test.ts#watch

Each answer's `position` is where it read up to. `{ after: token }` makes every answer include a command's writes;
`{ from: answer.position }` resumes from an answer already held, answering first when something changed since. Served by an
`Api`, each exposed query is also watched over RPC (`client["EverLoaned.watch"]({ params })`) and as Server-Sent
Events (`GET /queries/EverLoaned/watch?params=…`, see [serve](./serve)); an MCP tool call is one-shot, so MCP has no
watch.

## Position, frontier and head

Three words name where a store, a read and an answer stand:

- A **position** is what a store issues: an opaque string for the point an append left the store at. A command's
  result and an append's result carry one (`position`), and so does an answer. A position is only meaningful on
  the store that issued it: one from another store instance fails with `PositionFromAnotherInstance`.
- A **frontier** is what an answer includes: every event of its sources at or before it. On one store a frontier
  is one position, so an answer says it as `answer.position`. `upTo` and `after` take it as a token (an answer,
  or `{ position }`), and a watch's `from` as the position itself.
- The **head** is the store's latest position. `Queries.run` without `upTo` answers at the head, and a watch's
  first answer is at the head when it starts.

The [glossary](./glossary) holds these words with the rest of the library's vocabulary.

Next: [verify the model](./verify).
