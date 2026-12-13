---
title: "7. Deploying"
---

# 7. Deploying

Two paths to the same running `Api` over Postgres:

- **With [Alchemy](https://alchemy.run)**: one TypeScript program declares the Cloudflare Worker, its Hyperdrive
  connection to Postgres, the pre-deploy gate and the store's schema; `alchemy deploy` applies it. This is the 0.1
  path, and it is proven: `.github/workflows/deploy-smoke.yml` deploys it to Cloudflare and Neon, calls it over HTTP
  and MCP, and destroys it (DEP01).
- **Without Alchemy**: every value the code needs comes from `Config` (the host's environment), the schema is
  applied by one function, and the server is a Node process or any host that takes a web `fetch`.

## With Alchemy: a Cloudflare Worker over Neon

The example is the shipping company of
[`examples/company`](https://github.com/hzmmohamed/graph-eventstore/tree/main/examples/company), the model the
[demo](/demo) runs; your model takes its place. Its packages, beside step 1's:

```sh
npm install graph-eventstore-alchemy graph-eventstore-api graph-eventstore-postgres @effect/sql-pg pg
npm install -D alchemy@2.0.0-beta.88 @alchemy.run/cloudflare@2.0.0-beta.88 @effect/platform-node @cloudflare/workers-types
```

Alchemy is a beta; `graph-eventstore-alchemy` names the exact version it supports as its peer, and is the only
package that imports it. Nothing needs `wrangler`.

### The stack

`examples/company/alchemy.run.ts`: the gate (domain lint, registry evolution against what the last deploy
recorded) passes before the schema is applied over the migration connection, from the deploying machine; then the
Worker.

<<< @/../examples/company/alchemy.run.ts

### The Worker

`examples/company/src/Api.ts`: `GraphCloudflare.postgres` binds the store to the Hyperdrive connection;
`GraphCloudflare.serve` serves the `Api` (HTTP with OpenAPI, RPC and MCP) on one `fetch`, with the store built per
request (`live: false`, `migrate: false`: the schema is the deploy's) and a request context from a header.

<<< @/../examples/company/src/Api.ts

### The database

`examples/company/src/Db.ts`: Hyperdrive's origin is the deployed database, read from `GES_DATABASE_URL` on the
deploying machine only; `alchemy dev` connects to a local Postgres instead. Hyperdrive's query cache is disabled:
it would answer a query right after a command with the older, cached result.

<<< @/../examples/company/src/Db.ts

Alchemy ships no Neon resource at the version pinned, so the Neon database is created outside the stack (in
Neon's console, or its API as the workflow does): use the **direct** (unpooled) connection string, with
`?sslmode=require`.

### The commands

```sh
export CLOUDFLARE_ACCOUNT_ID=…   CLOUDFLARE_API_TOKEN=…   # the token: Workers Scripts edit, Hyperdrive edit, Account settings read
export DO_NOT_TRACK=1                                     # no Alchemy telemetry

pnpm exec alchemy dev                                     # workerd at http://localhost:1337, over a local Postgres
GES_DATABASE_URL="postgres://…neon.tech/neondb?sslmode=require" \
  pnpm exec alchemy deploy --stage "$STAGE" --yes         # prints the Worker's https://….workers.dev URL
pnpm exec alchemy destroy --stage "$STAGE" --yes          # removes what the stage deployed
```

These are the deploy workflow's commands (`deploying.test.ts` checks that they stay so). The state of each stage
is in Alchemy's local state files (`Alchemy.localState()`); Alchemy's remote state (`Cloudflare.state()`) shares it across machines.
Then call the Worker as on [step 6](./serve):

```sh
curl -X POST "$URL/commands/DepotOpened" -d '{"name":"Cairo East","city":"Cairo"}'
curl "$URL/openapi.json"
```

The workflow's smoke test, `examples/company/test/smoke.test.ts`, does the same through the generated RPC client
and an MCP client.

**AWS** (RDS and a Lambda function, the second stack of `docs/architecture/alchemy-integration.md` §3.3) is a later
target (todos L05b and L06); 0.1 ships the Cloudflare one.

## Without Alchemy

Every value is read from `Config`, so it is set in the host's environment and nothing else has to agree with it.
In the guide's code, `src/database.ts`:

<<< @/../examples/getting-started/src/database.ts

| Variable | Read by | What |
|---|---|---|
| `DATABASE_URL` | `Config.Redacted`, in `src/database.ts` (`migrate.ts` and `server.ts`) | the Postgres connection string; kept redacted in logs |
| `PORT` | `Config.Port`, in `src/server.ts` | the HTTP port; default 3000 |

`deploying.test.ts` checks that this table names every variable the code reads.

**1. Apply the schema**, once per deploy, from the deploying machine (or a release step): the store's table, its
side tables and indexes. Running it again applies nothing; a database whose layout is newer than the build is
refused before anything is written.

<<< @/../examples/getting-started/src/migrate.ts

**2. Start the server.** The store only checks the schema (`migrate: false`), so a server never runs DDL:

<<< @/../examples/getting-started/src/server.ts

```sh
DATABASE_URL=postgres://… node src/migrate.ts     # store schema applied to library_events
DATABASE_URL=postgres://… PORT=3000 node src/server.ts
curl -X POST localhost:3000/commands/BookAdded -d '{"title":"Seeing Like a State","isbn":"978-0300078152"}'
```

On a host that takes a web `fetch` (Deno, Bun, a Worker), `Http.toWebHandler(LibraryApi, Store)` is the whole
server. With `GES_PG_URL` set, `deploying.test.ts` runs both commands against that database and calls the server
over HTTP.

What 0.1 does not have yet: a command line for this path. The pre-deploy gate is `Graph.check(model)` in
`graph-eventstore-alchemy`, a plain function, but that package needs Alchemy installed; the `graph-eventstore`
CLI (todo L16, release 0.3) will run the gate, the schema and the rest as four commands against any Postgres.
