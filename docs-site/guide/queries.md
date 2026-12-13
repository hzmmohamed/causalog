---
title: "4. Queries"
---

# 4. Queries

A query answers from the events its sources select. Its sources are computed from its parameters: a lineage
(`tracesTo(id, { via })`, a walk over the backlinks, typed by the registry), a tag, a payload condition
(`.where({ field: value })`), or a combination (`Filter.or`, `Filter.and`). There is no join table and no
projection to keep up to date: the DAG is the index.

<<< @/../examples/getting-started/src/queries.ts

The fold says what the answer is: `list` maps each event, `exists` answers whether any event matched. Both are
order-independent by construction, so two replicas that hold the same events give the same answer whatever order
the events arrived in. `bound` declares the most events the query is expected to fold; `Model.make` warns about a query
that has neither a bound nor a materialisation policy (`QueryUnbounded`).

## Running them

`Queries.run(query, params)` answers with the fold's `value` and the position it read up to (`frontier`). With
`{ after: token }` it answers only once the store holds a command's events; a command's result is such a token:

<<< @/../examples/getting-started/test/queries.test.ts#run

Next: [verify the model](./verify).
