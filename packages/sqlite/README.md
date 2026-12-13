# @causalog/sqlite

The SQLite store of [causalog](../causalog#readme): the store layer over
`@effect/sql-sqlite-node`.

```sh
npm install causalog @causalog/sqlite effect @effect/sql-sqlite-node
```

`Sqlite.layer(registry, options)` is the entry's API (`api/causalog-sqlite.api.md`). Peers:
`causalog`, `effect` and `@effect/sql-sqlite-node` at `^4.2.1`.

Its options include the store's retention options (`RetentionOptions` of `causalog/store`):
`localOnlyTags` (kept, never sent) and `negatingTags` (a revocation, a return: never deleted while
an event it backlinks stays, `NEGATES_HELD`), for example `Sqlite.layer(registry, { negatingTags })`.

MIT — see [LICENSE](./LICENSE).
