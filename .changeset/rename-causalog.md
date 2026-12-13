---
"causalog": minor
"@causalog/postgres": minor
"@causalog/sqlite": minor
"@causalog/api": minor
"@causalog/testing": minor
"@causalog/alchemy": minor
---

The library is renamed `causalog` (DR-74), with the npm layout of DR-12: `graph-eventstore` is `causalog`,
`graph-eventstore-postgres`, `-sqlite`, `-api`, `-testing` and `-alchemy` are `@causalog/postgres`, `@causalog/sqlite`,
`@causalog/api`, `@causalog/testing` and `@causalog/alchemy`, and the template `create-graph-eventstore` is
`create-causalog` (`npm create causalog`). Subpath entries keep their paths (`causalog/store`, `causalog/memory`,
`@causalog/testing/laws`, `@causalog/alchemy/Cloudflare`, …). No export changes.

The stores' span and metric names follow: `graph_eventstore.*` spans are `causalog.*` (`causalog.append`,
`causalog.sqlite.append`, …) and `graph_eventstore_*` metrics are `causalog_*` (`causalog_appends_total`, …). The
Postgres store's append lock key is `causalog.append:<table>`: do not run a store from before the rename and one from
after it against the same table at the same time.

**Migrating:** replace `graph-eventstore` with `causalog` in imports and dependencies, and
`graph-eventstore-<x>` with `@causalog/<x>`.
