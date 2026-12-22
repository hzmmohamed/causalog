---
"causalog": minor
"@causalog/api": minor
---

Materialisation policies and `QueryBoundExceeded` (Q07, first half; #202, #353).

- **`Materialize`** (root): `Materialize.lazy()`, `warmOnActivity({ idle })` (15 minutes by default) and `alwaysWarm()`, given to `Query.make` as `materialize`. A policy lifts the query's `bound`, stands in for one in `Model.make`'s `QueryUnbounded` warning, and its kind is part of the query's fingerprint (`Deployment.queryFingerprint`), so changing it is a `QueryChanged` in `Deployment.diff`. A query with no policy keeps its fingerprint.
- **`Materialize.layer(model, { schema })`**: on a Postgres store, keeps the warm tables of the model's `alwaysWarm` queries for the layer's lifetime and of each `warmOnActivity` query from its first read until it is idle; `Queries.run` answers from a table exactly at the frontier and from its other engines otherwise. The projector runtime is loaded when the layer is built, not by `import "causalog"`.
- **`QueryBoundExceeded`** (root, `{ query, bound }`): `Queries.run` fails with it when a query has a `bound`, no policy, and its reference fold reads more events than the bound. `Queries.watch` does not refuse. `run`'s error type, and `Rewrite.verify`'s, gain it.
- **`@causalog/api`**: a query's procedure fails with `QueryBoundExceeded`, and its `POST /queries/{name}` endpoint answers 422 with the tagged error (in the OpenAPI document); the watch endpoint is unchanged.

**Migrating:** code that matches exhaustively on `Queries.run`'s errors handles `QueryBoundExceeded`; a query with a `bound` its fold outgrows needs a larger bound or a policy.
