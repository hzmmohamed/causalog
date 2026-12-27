# @causalog/sqlite

The SQLite store of [causalog](../causalog#readme): the store layer over
`@effect/sql-sqlite-node`.

```sh
npm install causalog @causalog/sqlite effect @effect/sql-sqlite-node
```

```ts example
import { SqliteClient } from "@effect/sql-sqlite-node"
import { Layer, Schema as S } from "effect"
import { Registry } from "causalog"
import { Sqlite } from "@causalog/sqlite"

const registry = Registry.define({
	Shipping: {
		PackageScanned: { payload: { hub: S.String }, oneFactPer: ["hub"] },
	},
})

/** The store in one file; `tableName` names its table (its side tables are named after it). */
export const Store = Sqlite.layer(registry, { tableName: "shipping_events" }).pipe(
	Layer.provide(SqliteClient.layer({ filename: "shipping.db" }))
)
```

Coding agents: read `node_modules/causalog/AGENTS.md` first (the rules of the API, a complete model, the
mistakes it prevents).

`Sqlite.layer(registry, options)` is the entry's API (`api/causalog-sqlite.api.md`); in a Cloudflare Durable
Object, `Sqlite.layerDurableObject(registry, options)` is the same layer binding at most 100 parameters a
statement. Peers:
`causalog`, `effect` and `@effect/sql-sqlite-node` at `^4.2.1`.

Its options include the store's retention options (`RetentionOptions` of `causalog/store`):
`localOnlyTags` (kept, never sent) and `negatingTags` (a revocation, a return: never deleted while
an event it backlinks stays, `NEGATES_HELD`), for example `Sqlite.layer(registry, { negatingTags })`.

MIT — see [LICENSE](./LICENSE).
