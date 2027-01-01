---
"@causalog/api": minor
---

`causalog migrate`, `causalog backfill` and `causalog manifest` deploy a model module to Postgres without Alchemy.
Each imports the module by path, as `inspect` does, and reads its `deploy` export beside the model: `store` (the
store's options), `projectors` (declared projectors) and `warm: { schema }` (the warm queries' tables), each
optional.

- `migrate` runs the deploy gate against the manifest the last deploy kept (`--manifest <file>`, else
  `DEPLOYED_MANIFEST`), applies the store's layout to `DATABASE_URL`, prints the table, the layout and the steps it
  applied, and writes the new manifest there. A refused deploy exits 1 and writes nothing.
- `backfill` fills the declared projectors and the `alwaysWarm` queries to the store's head within `--timeout` (10
  minutes by default), printing each unit's progress. A run that stops exits 1 naming the unit and its checkpoint,
  and the next run goes on from each checkpoint. It lists a warm query's old tables and keeps them; `--drop-old`
  drops them.
- `manifest` prints this build's deployment manifest, with no database.

The Postgres packages (`@causalog/postgres`, `@effect/sql-pg`, `@causalog/projection-postgres`,
`@causalog/projection-hosting`) are optional peers, imported only by these commands; a missing one is named.
`MainOptions.importPackage` replaces the import in a program or a test. No message prints `DATABASE_URL` or its
password.
