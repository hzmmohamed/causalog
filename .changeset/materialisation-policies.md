---
"causalog": minor
"@causalog/api": minor
---

Materialisation policies and `QueryBoundExceeded` (Q07, first half; #202, #353).

- **`Materialize`** (root): `Materialize.lazy()`, `warmOnActivity({ idle })` (15 minutes by default) and `alwaysWarm()`, given to `Query.make` as `materialize`. A policy lifts the query's `bound`, stands in for one in `Model.make`'s `QueryUnbounded` warning, and its kind is part of the query's fingerprint (`Deployment.queryFingerprint`), so changing it is a `QueryChanged` in `Deployment.diff`. A query with no policy keeps its fingerprint.
- The policies are declarations for now: the layer that keeps `alwaysWarm` and `warmOnActivity` queries' warm tables comes later (T45), and until then those queries are answered by their other engines.
- **`QueryBoundExceeded`** (root, `{ query, bound }`): `Queries.run` fails with it when a query has a `bound`, no policy, and its sources select more events than the bound up to the frontier, whichever engine answers: the fold in process (`{ explain: true }` too), a reducer answered by the store's SQL (counted with a `count()` statement at the same frontier), or a fold cache reading from scratch. Only a cached advance (and a warm table, once it lands) is exempt. `Queries.watch` does not refuse. `run`'s error type, and `Rewrite.verify`'s, gain it.
- **`Query.make`** throws on a `bound` that is not a whole number of events (0 or more).
- **`@causalog/api`**: a query's procedure fails with `QueryBoundExceeded`, and its `POST /queries/{name}` endpoint answers 422 with the tagged error (in the OpenAPI document); the watch endpoint is unchanged.

**Migrating:** code that matches exhaustively on `Queries.run`'s errors handles `QueryBoundExceeded`; a query with a `bound` its fold outgrows needs a larger bound or a policy.
