---
"graph-eventstore": minor
"graph-eventstore-api": minor
---

`Query.describe(q)` (QL07), on the query kit (`Model.kit(registry).Query`): a query printed as Cypher/GQL text, its sources as a `MATCH` pattern (role paths as labelled hops, `anyRole` as `-[*]->`, a union backlink as a label disjunction, `Filter.or` as `CALL { … UNION … }`, `.only` and `.where` as node properties, payload predicates and `occurredAt` windows as `WHERE`, parameters as `$name`) and its fold as the `RETURN` (`reduce` printed as an opaque call). The rules are `docs/architecture/reducers.md` §7. The Api appends it, in a `cypher` block, to each exposed query's OpenAPI operation and MCP tool description. No new root export.
