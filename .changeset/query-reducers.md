---
"graph-eventstore": minor
"graph-eventstore-postgres": minor
"graph-eventstore-sqlite": minor
"graph-eventstore-api": minor
"graph-eventstore-testing": minor
---

Reducers in the fold kit (QL03a, `docs/architecture/reducers.md`, DR-74 to DR-77): `exists(tag)`, `count(tag)`, `sum`, `min`, `max`, `latest`, `first` and `set` over one tag of the sources, each reading a value through a selector typed against that tag's events (`"id"`, `"occurredAt"`, `"payload.<field>"`, `"parents.<key>"`); `.exclude(revoker, via)` on any of them; `all({ … })` for a record; `groupBy(target, via, inner)` with role paths typed by the registry. `list` also takes a record of selectors. Additive: `exists()`, `count()`, `list(f)` and `reduce` answer as before, and 0.1's query fingerprints are unchanged.

- Postgres and SQLite provide `ReducerSql` (exported from `graph-eventstore/store`): `Queries.run` answers a reducer fold with one `SELECT … [GROUP BY]` over the events table, the WHERE from the store's filter compiler, unless a fold cache is in context; memory folds the in-memory triple, the reference every store equals.
- `Queries.run(q, p, { explain: true })` answers with a `witness` (the event each reducer chose, every contributor of a count or sum, each excluded event and its revoker).
- A data fold (a reducer, a `list` of selectors) is hashed into the query's fingerprint with the revision count of each tag its sources read (DR-76), and keys the fold cache by its spec, not a process-local number. A fold whose logic is a function is never kept beyond one process.
- `Query.answer`: the answer schema of a data fold (DR-77): an `Option` as `null`, `set` an array, `groupBy` a record. The Api's procedures, HTTP endpoints (OpenAPI) and MCP tools encode answers with it.
- `Model.make` warns `QueryFoldUnanalysed` on a `reduce` and refuses `ReducerPathMissing` (a `groupBy` inner reducer over a tag `via` gives no path). `Verify.orderIndependent` reports reducer folds as order-independent by construction. `Query.describe` prints reducers.
- New root export: the `Reducers` namespace (the types `Reducer`, `Excludable`, `Spec`, `FoldSpec`, `ListSpec`, `Exclusion`, `Selector`, `Selected`, `Witness`, `AnswerOf`, `Context`, and the defects `ReducerValueNotInteger` and `ReducerKeyUnresolved`); from `graph-eventstore/store`, `ReducerSql` and `ReducerStatement`. API budgets raised by those three declarations.
