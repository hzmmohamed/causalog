# @causalog/projection-postgres

[causalog](../causalog#readme)'s projector over Postgres: a projector declares its tables in DDL, its handlers
return intents (`@causalog/projection`), and the runtime catches its tables up with the store, a step at a time,
each step one transaction with its checkpoint.

```sh
npm install causalog @causalog/postgres @causalog/projection-postgres effect @effect/sql-pg pg
```

| Entry | What it holds |
|---|---|
| `@causalog/projection-postgres` | `Builder`, `Declaration`, `Lint`, `Parse`; `Catalog`, `Diff`, `Setup`, `Metadata`; `Runtime`, `CatchUp`, `Checkpoint`, `Feed`, `Consumer`, `Emit`, `SqlIntent`, `Lookup`, `ProjectionLocks`, `Undecodable`; `Rows`; `Tombstone` (the rows a delete marks) and `Warm` (the warm tables a query reads: `Warm.layer` on a server, `Warm.projectors` for a drain, `Warm.leftovers` and `Warm.drop` for the old ones) |
| `@causalog/projection-postgres/qb` | `QbTable`, `QbStatements`, `QbSqlite`: tables declared with effect-qb |
| `@causalog/projection-postgres/testing` | a scratch schema and a harness for a projector's tests |

effect-qb is an optional peer: install it (`effect-qb`) to declare tables with `Table.make`. The root loads it only
when a projector declares such a table, and runs without it otherwise.

ESM only: the package ships no CommonJS build (effect-qb, which `./qb` builds on, ships none). Import it from an ES
module.

Coding agents: read `node_modules/causalog/AGENTS.md` first (the rules of the API, a complete model, the
mistakes it prevents).
