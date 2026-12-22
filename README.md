# causalog

Entity-less event sourcing over one append-only log: content-addressed events
linked by typed backlinks into a DAG, commands that check requirements over
queries, rules checked under merge by `Verify`, and memory, SQLite and Postgres
stores. Built with [Effect](https://effect.website).

```ts
import { Schema as S } from "effect"
import { Model, Registry } from "causalog"

const events = Registry.define({
	Shipping: {
		PackageRegistered: { payload: { ref: S.String }, oneFactPer: ["ref"] },
	},
})

const { Command } = Model.kit(events)

// A fact recorded, not decided: the command is derived from the event (input `{ ref }`).
const PackageRegistered = Command.record("PackageRegistered", { offline: true })

export const Shipping = Model.make("Shipping", { events, commands: [PackageRegistered], queries: [] })
```

The whole example, with queries, requirements, rules and its Api, is
[`examples/company/src/Company.ts`](examples/company/src/Company.ts).

Extracted from the RouteLab monorepo on 2026-12-10 to be developed in the open.

**[Try the in-browser demo](https://hzmmohamed.github.io/causalog/demo)**: a day at a shipping company's
depot, run in your browser on the memory store, ending with Verify breaking a rule on purpose. The
[docs site](https://hzmmohamed.github.io/causalog/) has the reference pages.

- `packages/causalog` — the library: what a model is written with (the root entry), the store
  contract (`causalog/store`) and the memory store (`causalog/memory`)
- `packages/postgres` — the Postgres store (`@effect/sql-pg` and `pg` as peers)
- `packages/sqlite` — the SQLite store (`@effect/sql-sqlite-node` as a peer)
- `packages/api` — a model's exposed commands and queries as RPC and HTTP
- `packages/testing` — `Verify.model`, `Story`, the conformance suite, the differential test, the library fixture and the laws
- `packages/alchemy` — a model on Cloudflare, wired by Alchemy (`CausalogCloudflare`)
- `packages/json-logic-effect` — JSONLogic with Effect Schema (a dependency)

## Development

Node 22.18 or later (`.nvmrc`) and pnpm 12.16.0 (`corepack enable` picks it up from
`packageManager`). At the root: `pnpm install`, `pnpm build`, `pnpm typecheck`, `pnpm lint`,
`pnpm test`, and `pnpm plan-graph` (checks the dependency graph of
`docs/plans/2026-12-11-rebuild-plan.md`). The tests read every workspace package from its source,
so `pnpm test`, or one file (`pnpm exec vitest run src/test/Foo.test.ts` in a package), needs no build
first; `pnpm typecheck` and the dist checks do. `AGENTS.md`, "The test loop", has the rest.

### Running the Postgres suite

`pnpm test` needs no database: without `GES_PG_URL` every suite that needs Postgres is skipped,
and the run ends by listing the skipped files. With `GES_PG_URL` set they run against that
database (PostGIS required: the projector emit tests use geometry columns).

`compose.yaml` starts Postgres 16 and 17 with PostGIS (user `postgres`, password `password`,
database `ges`):

```sh
docker compose up -d --wait
```

Point `GES_PG_URL` at one of them:

- Postgres 16: `GES_PG_URL=postgres://postgres:password@localhost:5416/ges`
- Postgres 17: `GES_PG_URL=postgres://postgres:password@localhost:5417/ges`

For example `GES_PG_URL=postgres://postgres:password@localhost:5416/ges pnpm test`, or only the
Postgres store's package: `GES_PG_URL=... pnpm --filter @causalog/postgres test` (its tests
load every package from source). The feed load benchmark (`FeedLoad.pg.test.ts`) also needs
`FEED_LOAD=1`.

The compose servers run without fsync (`compose.yaml`): they are thrown away, and a run's end then
takes a fraction of a second instead of syncing every file the run wrote. Each run's test files clone a
template database that has the server's extensions (PostGIS) installed once
(`packages/postgres/src/test/globalSetup.ts`). `CAUSALOG_TEST_BUDGET=fast` cuts the property tests'
runs to a tenth while iterating; the full budgets are the default, and what CI runs.
