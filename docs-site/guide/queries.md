---
title: "4. Queries"
---

# 4. Queries

A query answers from the events its sources select. Its sources are computed from its parameters: a lineage
(`tracesTo(id, { via })`, a walk over the backlinks, typed by the registry), a tag, a payload condition
(`.where({ field: value })`), or a combination (`Filter.or`, `Filter.and`). There is no join table and no
projection to keep up to date: the DAG is the index.

<<< @/../examples/getting-started/src/queries.ts

Several ids in `tracesTo` mean all of them. For any of them, `tracesToAny(ids, { via })` takes the same path:
`Filter.tag("BookLoaned").tracesToAny([book1, book2], { via: "book" })` selects the loans of either book. It is
`Filter.or` of one `tracesTo` per id, and every store reads it as that `or`: a command that read through it
conflicts with a later loan of one of those books, not of another.

The fold says what the answer is: `list` maps each event, `exists` answers whether any event matched. Both are
order-independent by construction, so two replicas that hold the same events give the same answer whatever order
the events arrived in. `bound` declares the most events the query is expected to fold; `Model.make` warns about a query
that has neither a bound nor a materialisation policy (`QueryUnbounded`). The rest of the fold kit (`count`, `sum`,
`min` and `max`, `latest` and `first`, `set`, `exclude`, `groupBy`), sources written as templates, and
`Query.describe` are on [Reducers and query patterns](./query-language).

## Running them

`Queries.run(query, params)` answers with the fold's `value` and the position it read up to (`frontier`). With
`{ after: token }` it answers only once the store holds a command's events; a command's result is such a token:

<<< @/../examples/getting-started/test/queries.test.ts#run

## Watching them

`Queries.watch(query, params)` is a stream of answers: the answer at the store's head, then one each time the
store holds new events the sources select, the query folded again up to them. An append the sources do not select
emits nothing, and neither does one that leaves the answer as it was: two answers in a row are never equal.

<<< @/../examples/getting-started/test/queries.test.ts#watch

Each answer's `frontier` is where it read up to. `{ after: token }` makes every answer include a command's writes;
`{ from: frontier }` resumes from an answer already held, answering first when something changed since. Served by an
`Api`, each exposed query is also watched over RPC (`client["EverLoaned.watch"]({ params })`) and as Server-Sent
Events (`GET /queries/EverLoaned/watch?params=…`, see [serve](./serve)); an MCP tool call is one-shot, so MCP has no
watch.

Next: [verify the model](./verify).
