# @causalog/postgres

The Postgres store of [causalog](../causalog#readme): the store, reader and writer layers over
`@effect/sql-pg`, with LISTEN/NOTIFY delivery and filters compiled to SQL.

```sh
npm install causalog @causalog/postgres effect @effect/sql-pg pg
```

`Postgres.layer` and its options are the entry's API (`api/causalog-postgres.api.md`). Tested
against Postgres 16 and 17. Peers: `causalog`, `effect` and `@effect/sql-pg` at `^4.2.1`, `pg`.

MIT — see [LICENSE](./LICENSE).
