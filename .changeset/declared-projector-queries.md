---
"causalog": minor
"@causalog/projection-postgres": minor
---

Declared projectors as queries (Q08). `Projector.query(projector, name, { params, read })` from
`@causalog/projection-postgres` reads a declared projector's tables as a query: `read` takes the parameters and
returns an `Effect` that reads the tables with the `SqlClient`. Put the query in the model, and `Warm.layer` keeps
its projector under the projector's own id and schema (one run for every query over it), answers the query at the
projector's checkpoint and reports it in `Warm.health`. The policy is `Materialize.alwaysWarm()` unless `materialize`
says `warmOnActivity`; `description` and `answer` are optional.

The answer's `position` is the projector's checkpoint, which may be behind the head, and a read-your-writes token
(`{ after }`) past it fails with `PositionAhead` rather than being answered behind it. Without the layer,
`Queries.run` fails with the new `QueryUnserved` (its `query`; HTTP 503), which is in `run`'s error type only for a
declared query. Such a query takes no `upTo` and no `explain`, and `Queries.watch` dies on it.

`causalog`: `Query` has an optional `declared` (the projector's id and its declaration, as data), which
`Deployment.queryFingerprint` hashes, so adding a column to the projector's table changes the query's fingerprint;
the read function is not hashed (DR-76). `QueryUnserved` is exported at the root.
