---
"causalog": minor
"@causalog/postgres": minor
"@causalog/sqlite": minor
---

The Postgres and SQLite stores are packages of their own (T44a): `@causalog/postgres` (peer dependencies `@effect/sql-pg` and `pg`) and `@causalog/sqlite` (peer dependency `@effect/sql-sqlite-node`), each depending on `causalog`. The core's `./postgres` and `./sqlite` entries are removed, with no compatibility re-exports; no published entry of the core loads a SQL driver, and the core no longer depends on `pg`.

**Removed entries:**

- `causalog/postgres`: `PostgresStoreLayer`, `PostgresReaderLayer`, `PostgresWriterLayer`, `PostgresStoreOptions`, `postgresStoreSchema`, `PostgresStoreSchema`, `describeSqlError`, `liveNodesCreatedTotal` — now exported, unchanged, by `@causalog/postgres`.
- `causalog/sqlite`: `SqliteStoreLayerWith`, `SqliteStoreOptions` — now exported, unchanged, by `@causalog/sqlite`.

**New entry:** `causalog/internal`, the store kit the two store packages import (append plan, positions, migrations, decoding helpers, the store layer builder). It is not public API: no semver promise covers it.

`Deployment.ManifestOptions.store` is typed structurally (`table`, `ddlHash`, `layout`, `syncTable`); `postgresStoreSchema(options)` from `@causalog/postgres` still fits it.

**Migrating:** `import { PostgresStoreLayer } from "causalog/postgres"` becomes `import { PostgresStoreLayer } from "@causalog/postgres"`, and `causalog/sqlite` becomes `@causalog/sqlite`; add the package and its driver to your dependencies.
