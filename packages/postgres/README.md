# @causalog/postgres

The Postgres store of [causalog](../causalog#readme): the store, reader and writer layers over
`@effect/sql-pg`, with LISTEN/NOTIFY delivery and filters compiled to SQL.

```sh
npm install causalog @causalog/postgres effect @effect/sql-pg pg
```

```ts example
import { PgClient } from "@effect/sql-pg"
import { Config, Layer, Schema as S } from "effect"
import { Registry } from "causalog"
import { Postgres } from "@causalog/postgres"

const registry = Registry.define({
	Shipping: {
		PackageScanned: { payload: { hub: S.String }, oneFactPer: ["hub"] },
	},
})

/** The store over Postgres, its connection from `DATABASE_URL`. */
export const Store = Postgres.layer(registry, { tableName: "shipping_events" }).pipe(
	Layer.provide(PgClient.layerConfig({ url: Config.Redacted("DATABASE_URL") }))
)
```

Coding agents: read `node_modules/causalog/AGENTS.md` first (the rules of the API, a complete model, the
mistakes it prevents).

`Postgres.layer` and its options are the entry's API (`api/causalog-postgres.api.md`). Tested
against Postgres 16 and 17. Peers: `causalog`, `effect` and `@effect/sql-pg` at `^4.2.1`, `pg`.

The layers differ in what they provide and run, not in flags:

- `Postgres.layer` migrates the layout as it starts and runs the live machinery (LISTEN, the frontier's
  poll) for `subscribe`; with `layout: "check"` it runs no DDL and waits for the deploy step's migration.
- `Postgres.layerQueue` adds `SyncQueue`, the outbound queue, over a layout that keeps it (`syncQueue: true`).
- `Postgres.layerServerless` is for short-lived hosts: no DDL, no LISTEN, no poll, and no `subscribe`.
- `Postgres.layerReader` and `Postgres.layerWriter` are the standalone read and write sides.

The layout steps take the same options value (`Postgres.options`): `Postgres.migrate` applies the layout (and,
given `{ backfill: registry }`, the backlinks the registry added to older events), `Postgres.layout` reads what
the database holds, and `Postgres.describe` gives the objects and the DDL hash a deployment manifest records.

```ts example
import { Effect, Schema as S } from "effect"
import { Registry } from "causalog"
import { Postgres } from "@causalog/postgres"

const registry = Registry.define({
	Shipping: {
		PackageScanned: { payload: { hub: S.String }, oneFactPer: ["hub"] },
	},
})

const options = Postgres.options({ tableName: "shipping_events", syncQueue: true })

/** The deploy step: the layout, then the backlinks the registry added. */
export const deploy = Effect.asVoid(Postgres.migrate(options, { backfill: registry }))

/** The service: it waits for that layout, and keeps the outbound queue. */
export const Store = Postgres.layerQueue(registry, { ...options, layout: "check" })
```

Its options include the store's retention options (`RetentionOptions` of `causalog/store`):
`localOnlyTags` (kept, never sent) and `negatingTags` (a revocation, a return: never deleted while
an event it backlinks stays, `NEGATES_HELD`), for example `Postgres.layer(registry, { tableName, negatingTags })`.

A replicated chain (`SyncInbox.insertReplicatedEvents`, which a sync hub calls once per chain) is
stored in one transaction: one append lock, one parents read, one multi-row insert, one commit, holding
one connection for the batch. A hub function serving one request at a time needs a pool of **2
connections** (the chain's transaction and the reads around it); `n` requests at once need `n + 1`
(`docs/spec/sync-protocol.md` §14). The append lock is held for the whole chain, so the hub passes at
most 500 events per call.

MIT — see [LICENSE](./LICENSE).
