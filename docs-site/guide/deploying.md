---
title: "7. Deploying"
---

# 7. Deploying

Three paths to a running `Api`, the first two over Postgres:

- **With [Alchemy](https://alchemy.run)**: one TypeScript program declares the Cloudflare Worker, its Hyperdrive
  connection to Postgres, the pre-deploy gate and the store's schema; `alchemy deploy` applies it. This is the 0.1
  path, and it is proven: `.github/workflows/deploy-smoke.yml` deploys it to Cloudflare and Neon, calls it over HTTP
  and MCP, and destroys it (DEP01).
- **With Alchemy, on one Durable Object**: no database at all. The whole store lives in one Cloudflare Durable
  Object, and the `Api` runs beside it ([below](#with-alchemy-one-unit-on-a-durable-object)).
- **Without Alchemy**: every value the code needs comes from `Config` (the host's environment), the schema is
  applied by one function, and the server is a Node process or any host that takes a web `fetch`.

## With Alchemy: a Cloudflare Worker over Neon

The example is the shipping company of
[`examples/company`](https://github.com/hzmmohamed/causalog/tree/main/examples/company), the model the
[demo](/demo) runs; your model takes its place. Its packages, beside step 1's:

```sh
npm install @causalog/alchemy @causalog/api @causalog/postgres @effect/sql-pg pg
npm install -D alchemy@2.0.0-beta.88 @alchemy.run/cloudflare@2.0.0-beta.88 @effect/platform-node @cloudflare/workers-types
```

Alchemy is a beta; `@causalog/alchemy` names the exact version it supports as its peer, and is the only
package that imports it. Nothing needs `wrangler`.

### The stack

`examples/company/alchemy.run.ts`: the gate (the core's `Deployment.check`, with the registry's evolution against
what the last deploy recorded) passes before the schema is applied over the migration connection, from the deploying machine; then the
Worker.

<<< @/../examples/company/alchemy.run.ts

### The Worker

`examples/company/src/Api.ts`: `CausalogCloudflare.layerPostgres(registry, connection, options)` binds the store to the
Hyperdrive connection;
`CausalogCloudflare.serve` serves the `Api` (HTTP with OpenAPI, RPC and MCP) on one `fetch`, with the store built per
request (`Postgres.layerServerless`: no DDL and no LISTEN, the layout is the deploy's). The `Api` it serves carries
its own request context, the courier from a header (`Api.withRequestContext`).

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

### The projectors

A Worker steps the declared projectors from a Queue of wake signals: `CausalogCloudflare.drain(model, { classes,
budget, projectors })` is the `process` function `Cloudflare.Queues.consumeQueueMessages` takes. A batch is one run
of the drain (`Drain.run` of `@causalog/projection-hosting`) within `budget`: the projectors of `classes` that a
signal's tags name are stepped to the store's head over the Worker's Postgres store (`layerPostgres`'s Layer) and a
client on their database. A message is acked when its projectors reached the head, retried when the run left them
behind (the queue's `maxRetries` and `retryDelay` apply), and acked with one warning naming its id when its body is
not a wake signal. The projectors' setup is the deploy step's; the drain runs none.

The deploy step is `Backfill.run(projectors, { budget, onProgress })` of `@causalog/projection-hosting`, run before
traffic reaches the new code. It takes the declared projectors and the warm queries' (`Warm.projectors(model, {
schema })` of `@causalog/projection-postgres`, for a host without `Warm.layer`), runs each one's setup, and steps it
to the store's head within one budget, calling `onProgress({ unit, checkpoint, head })` as it goes; its report is
the drain's (`Drain.DrainReport`). It never applies an event twice: an interrupted run, or one that failed, leaves
what it committed, and the next goes on from each unit's checkpoint. Two runs at once share the work. The first unit
it cannot fill ends the run with `Drain.UnitIncomplete`, naming the unit, its checkpoint and the head (a handler's
failure, a setup that failed, the budget running out). `Causalog.Materialisation`, below, runs it at deploy.

A Worker is a short-lived host, so the projector's lease, its long-running runtime (`run`, which holds the lease
and follows the store) and the shared feed are not for it: they need a process that stays up, as on a server or a
Kubernetes runner. The Worker only steps, within each batch's budget.

**AWS** (RDS and Lambda functions, the second stack of `docs/architecture/alchemy-integration.md` §3.3):
`@causalog/alchemy/Aws` gives the Postgres store on a function over `RDS.Connect` (`CausalogAws.layerPostgres`), the
wake as one SQS queue per class (`CausalogAws.wake`, `CausalogAws.wakeQueues`) and the drain on those queues.
`CausalogAws.consumeWakes(model, { projectors, services })`, in the drain function's construction phase, subscribes it
to the three queues: INTERACTIVE's batches are not gathered, NEAR's are gathered for up to 2 seconds, and ANALYTIC's,
sent every append, for up to a minute, so an ANALYTIC projector runs at most a minute behind. There is no schedule,
so an idle stack invokes nothing and sends the database no query. Each batch is a drain run by the Worker's rules,
within the invocation's remaining time less a margin (`CausalogAws.layerBudget`); a message left behind is named in
the batch response and delivered again. Give the drain function a timeout of at most 60 seconds: the queues'
visibility timeouts are six times that plus the batching window, as AWS advises (6 minutes, 6 minutes 2 seconds for
NEAR, 7 minutes for ANALYTIC), fixed because the writer declares the same queues without knowing the drain's timeout.
A longer timeout means a batch whose function crashed or timed out waits up to that long before it is delivered again; in exchange, a batch Lambda throttles is not counted towards the dead-letter queue's 5 receives. AWS refuses a drain timeout above the visibility timeout; one between 60 seconds and it risks a
batch delivered again while it still runs. `examples/aws` deploys a writer and a drain over
an Aurora cluster with them, reading no environment variable. Applying the store's schema inside the VPC is still to
come (L07).

`CausalogAws.alarms(model, { notify?, age?, deadLetters? })`, in the stack, declares six CloudWatch alarms, two per
wake queue. One fires when the queue's oldest message has been over a minute old two minutes in a row (three minutes
for ANALYTIC, whose messages wait up to a minute by design): the projectors are behind, or the drain is not running.
SQS reports that age once a minute, so an alarm fires about three minutes after a drain stops, not within a query's
freshness requirement, and an `age` limit under a minute is refused. The other fires when the queue's dead-letter
queue holds a message: a wake its drain failed 5 times. While a long fill runs, a message whose projector is still
behind can land there too. `notify` takes the SNS topics to tell when an alarm fires and when it clears; both limits
can be set per class (`age: { NEAR: "5 minutes" }`, `deadLetters: { ANALYTIC: 10 }`). Cloudflare has no alarm to
declare: its alerting offers none on a queue's backlog.

### Warm queries, filled by the deploy

`Causalog.Materialisation(id, { model, query, schema, url })`, in the stack after `Causalog.StoreSchema`, fills a
`Materialize.alwaysWarm()` query's tables in `schema` to the store's head before the deploy returns: its apply is
`Backfill.run` of that one unit, over `url` from the deploying machine. Alchemy prints each progress note
(`CatalogueSize: 1200 of 5000 events`), and the resource's attributes name the query, its fingerprint and the head
it reached. The second form, `Causalog.Materialisation(id, { projector, url })`, fills a declared projector the same
way. The package's README has the whole stack.

- **A deploy with nothing changed plans nothing.** A changed fold is another generation of tables: the deploy
  plans an update and fills the new tables, while the old ones keep answering the old code. A declared projector's
  `.version` bump replays it.
- **One generation back is kept.** After the new tables are filled, the previous generation stays, so a rollback
  finds its tables at the head; the one before it is dropped (`Warm.drop`). Removing the resource from the stack
  drops both generations it holds. A declared projector's tables are the application's, and stay.
- **A fill that runs out of time fails, and the next deploy goes on.** The apply waits `timeout` (30 minutes unless
  given), then fails with `MaterialisationIncomplete`, naming the query, its checkpoint and the head (with `runOn`,
  before any slice answered, it says those are unknown). What it committed stays: the next deploy goes on from
  that checkpoint, and no event is applied twice.
- **The stack's state holds data, not code.** The query, the model and the projector stay in the deploying process;
  the state holds the query's name, its fingerprint, the schema and the connection string as a `Redacted`. Alchemy
  writes a `Redacted` value in the clear in its state unless the state store encrypts it, so keep the state where
  only the deployers can read it.

**A database the deploying machine cannot reach** (in a VPC's private subnets, as `examples/aws`'s): give the
resource `runOn: { invoke, slice }` and no `url`, and the fill runs in slices on a function inside the network. The
function answers each slice with `CausalogAws.serveBackfill(model, { schema, projectors, services })` in its
construction phase; give it a timeout a few seconds above `slice`, and at most Lambda's 15 minutes.

<<< @/../examples/aws/src/Backfill.ts

The deploy's `invoke` calls that function with one request, `{ _tag: "BackfillSlice", query, fingerprint, slice }`
as JSON (the AWS SDK's `Invoke`, with the deploying machine's credentials), and returns its answer, as a value or as
the JSON the function returned. The deploy asks for slices until the unit is at the head. A slice that fails is
retried, and the third failure in a row fails the apply with its cause. A function that runs other code than the
deploy (another fingerprint) refuses the slice, and the apply fails at once. An interrupted deploy starts no further
slice. The deploying machine cannot drop tables there, so with `runOn` a replaced generation is left for
`Warm.leftovers` and `Warm.drop` to remove from inside the network.

## With Alchemy: one unit on a Durable Object

`CausalogCloudflare.unit(api, options)` puts a model on one Durable Object instead of Postgres. The whole store of
the model lives in the object's SQLite storage (a **unit**: `UnitStore` of `@causalog/do`), and the `Api`'s HTTP,
RPC and MCP surfaces run in the object, next to the events. The Worker only forwards each request there, so a
command costs it one round trip however much the command reads. Call it in the Worker's construction phase, where
the Postgres Worker calls `serve`:

```text
// The Worker's construction phase (Cloudflare.Worker's Effect), in place of layerPostgres and serve.
const unit = yield* CausalogCloudflare.unit(Api.withAuthentication(LibraryApi, { provider }), {
  jurisdiction: "eu",                 // chosen before the first deploy
  sync: { admit, receive, backupSafe }, // optional: devices sync at /sync
  sockets: { filter },                // optional: live clients at /events
})
return { fetch: unit.fetch }
```

It declares one Durable Object class, `<Model>Unit` (`LibraryUnit` for the model `Library`), with SQLite storage,
and every request reaches its one object, named after the model. The object opens its store on the first request
after it wakes and keeps it, so a request runs no layout statement. A command's answer carries its commit token, as
with `serve`.

**When to choose a unit.** A unit needs no database, no connection string and no schema step, and its reads are
local. Choose it for a model whose events fit in one object. Choose Postgres when the model may outgrow one, or
when other systems must read its tables. The limits are the object's:

- **One writer.** One object is one single-threaded writer: about 1,000 requests a second for the whole model.
- **10 GB.** An object stores at most 10 GB. The unit logs a warning past 8 GB, and at 10 GB it refuses every
  write, while reads still answer. A unit has no outbox and no replica yet, so nothing moves its events elsewhere.
- **Errors.** An object that is overloaded answers 503 `StorageBusy`, and one that cannot be reached or restarted
  before it answered answers 503 `StorageUnreachable`, both retryable. The Worker never sends a request twice, since
  a command may have run, so the client decides. A unit written by a newer build answers 500, and the log names
  both layouts.
- **MCP sessions** live in the object. A client opens a new session once the object hibernates.

**Choose the jurisdiction first.** `jurisdiction` (`"eu"`, `"fedramp"`, …) keeps the object inside that
jurisdiction, and `locationHint` (`"weur"`, `"enam"`, …) creates it near that location. Neither can change later.
An object in a jurisdiction is a different object from the one of the same name outside it, so a jurisdiction
added after the first deploy starts an empty unit, and an object stays where it was created. `alchemy dev` ignores
jurisdictions, because local `workerd` does not implement them, so only the deployed account shows where the
object lives.

**Sync and live clients.** With `sync` (the options of `SyncHub.make`, `@causalog/do/sync`), devices sync with
`Sync.http` at `/sync`, or at `sync.path`. They are authenticated by the `Authentication` service given to the
construction phase, the only service of the Worker that reaches the object. `@causalog/sync` is loaded only when
`sync` is given. With `sockets`, `Subscriptions.connect` listens at `/events`, or at `sockets.path`. Its `filter`
is the permission check for each connection. A command over HTTP, a device's push and a live client all read and
write the one store.

## Without Alchemy

Every value is read from `Config`, so it is set in the host's environment and nothing else has to agree with it.
In the guide's code, `src/database.ts`:

<<< @/../examples/getting-started/src/database.ts

| Variable | Read by | What |
|---|---|---|
| `DATABASE_URL` | `Config.Redacted`, in `src/database.ts` (`migrate.ts` and `server.ts`) | the Postgres connection string; kept redacted in logs |
| `PORT` | `Config.Port`, in `src/server.ts` | the HTTP port; default 3000 |
| `DEPLOYED_MANIFEST` | `Config.String`, in `src/migrate.ts` | required: the path where the deploys keep their manifest, which the gate checks the registry against (below) |

`deploying.test.ts` checks that this table names every variable the code reads.

**1. Gate the deploy and apply the schema**, once per deploy, from the deploying machine (or a release step).
`migrate.ts` refuses to run without `DEPLOYED_MANIFEST`, the path where the deploys keep their manifest: keep that
file with the deploy (a release artefact, a bucket, the repository), not on the machine that happens to run it.

- **The first deploy** finds no file at that path: the gate has no registry to compare with, so it passes, and the
  new manifest is written there once the schema is applied.
- **Every later deploy** reads that file as `previous`: `Deployment.gate` fails with `DeployRefused`, naming each
  finding, when this build's registry cannot read what the last deploy's registry wrote. Nothing is written then:
  the gate runs before the schema, and the kept manifest stays as it was.
- **A file that is not a version 2 manifest** (a version 1 one, from before the manifest recorded the registry's
  description) is refused with a message naming it, before anything is written. Remove it to deploy as a first
  deploy.

The SQLite template (`npm create causalog -- --template sqlite`) runs the same gate, with the same
`DEPLOYED_MANIFEST`, in its `src/gate.ts`: its server checks the deploy when it starts, before the store opens the
database file and applies the schema, and keeps the new manifest once the file is open.

Then the store's table, its side tables and indexes are applied. Running it again applies nothing; a database whose
layout is newer than the build is refused before anything is written.

<<< @/../examples/getting-started/src/migrate.ts

**2. Start the server.** The store only checks the layout (`layout: "check"`), so a server never runs DDL:

<<< @/../examples/getting-started/src/server.ts

```sh
DATABASE_URL=postgres://… DEPLOYED_MANIFEST=deploy/manifest.json node src/migrate.ts   # store schema applied to library_events
DATABASE_URL=postgres://… PORT=3000 node src/server.ts
curl -X POST localhost:3000/commands/BookAdded -d '{"title":"Seeing Like a State","isbn":"978-0300078152"}'
```

On a host that takes a web `fetch` (Deno, Bun, a Worker), `Api.toWebHandler(LibraryApi, Store)` is the whole
server: HTTP, RPC and MCP on one `fetch`. With `GES_PG_URL` set, `deploying.test.ts` runs both commands against that database and calls the server
over HTTP.

### With the causalog commands

The `causalog` command of `@causalog/api` runs the same steps with no code of your own: `causalog migrate` is
`migrate.ts` (the gate, the schema, the manifest kept), `causalog backfill` fills the projectors and the warm
queries, and `causalog manifest` prints the manifest ([Command line](./cli#deploying-to-postgres)). They import a
model module by path, which exports the model and, beside it, `deploy`: what the commands read.

```ts example
// src/deploy.ts
import { Materialize, Model, Registry } from "causalog"
import { Schema as S } from "effect"

const library = Registry.define({
  Catalog: { BookAdded: { payload: { title: S.String }, oneFactPer: ["title"] } },
})
const { Filter, Query } = Model.kit(library)

/** Kept warm: `causalog backfill` fills its table before the server starts. */
const CatalogueSize = Query.make("CatalogueSize", {
  description: "How many books the catalogue holds.",
  params: {},
  sources: () => Filter.tag("BookAdded"),
  fold: (f) => f.count(),
  materialize: Materialize.alwaysWarm(),
})

export default Model.make("Library", { events: library, commands: [], queries: [CatalogueSize], rules: [] })

/**
 * What the deploy commands read: the store's options (`Postgres.migrate`'s), the declared projectors
 * (`Projector…build()`, none here) and the schema of the warm queries' tables. Each key is optional.
 */
export const deploy = {
  store: { tableName: "library_events" },
  projectors: [],
  warm: { schema: "library_warm" },
}
```

| Variable | Read by | What |
|---|---|---|
| `DATABASE_URL` | `causalog migrate`, `causalog backfill` | the Postgres connection string; no message of the commands prints it or its password |
| `DEPLOYED_MANIFEST` | `causalog migrate` | the path where the deploys keep their manifest, as `migrate.ts` reads it; `--manifest <file>` in its place |

```sh
npm install @causalog/api @causalog/postgres @effect/sql-pg pg     # and @causalog/projection-postgres @causalog/projection-hosting for projectors or warm queries

DATABASE_URL=postgres://… DEPLOYED_MANIFEST=deploy/manifest.json causalog migrate src/deploy.ts   # gate, schema, manifest
DATABASE_URL=postgres://… causalog backfill src/deploy.ts                                        # each unit to the head
DATABASE_URL=postgres://… PORT=3000 node src/server.ts
causalog manifest src/deploy.ts                                                                   # this build's manifest, no database
```

- **`migrate`** refuses as `migrate.ts` does, writing nothing: a finding of the gate (exit 1, each finding on
  standard error), a file at the manifest's path that is not a version 2 manifest (named), no `DATABASE_URL`, no
  manifest path. Run again, it applies no step.
- **`backfill`** runs before traffic reaches the new code, within `--timeout` (10 minutes by default). A run that
  stops exits 1 naming the unit and its checkpoint, and keeps what it committed: run it again and it goes on from
  each unit's checkpoint, applying no event twice.
- **Old warm tables.** A warm query whose fold changed gets new tables; `backfill` lists the old generation and
  keeps it, since a process still on the old build reads it. Once none does, a deploy later, `causalog backfill
  --drop-old` drops it.

`deploying.test.ts` deploys the guide's model so: `causalog migrate`, `backfill` and `manifest`, then the server.

## The gate without Alchemy

The pre-deploy gate is the core's: `Deployment.check(model, options)` reports what fails a deploy, and
`Deployment.gate(model, options)` fails with `Deployment.DeployRefused`, which holds the same findings, when it reports
anything. `Causalog.Gate(id, { model, … })` in `@causalog/alchemy` is a Resource over the same function. Its id is
where the stack keeps the registry the next deploy is checked against, so it stays the same from one deploy to the
next (`"CompanyGate"` in the stack above). `migrate.ts` above runs
`Deployment.gate` before it applies the schema, so a deploy the gate refuses writes nothing.

Each check runs only when its option is given, and each finding holds its `message`, the line `DeployRefused`
prints for it:

| Option | Finding | Fails on |
|---|---|---|
| `lock` | `RuleLockBroken` (`rule`, `problem`, `detail`) | a locked rule deleted, weakened or downgraded, against the lock file (`Deployment.Lock.render` of `Deployment.Lock.of(model)`, which `Verify.model`'s `lock` writes) |
| `domains: { baseline }` | `DomainLintUnaccepted` (`finding`) | a cross-domain link, cycle or rule finding the baseline file (`DomainLint.baselineOf`) does not accept |
| `previous` | `RegistryIncompatible` (`incompatibility`) | a registry that cannot read what the previous manifest's registry wrote (`Registry.incompatibilities`) |
| `devices` | `DevicesStranded` (`fingerprint`, `tag`, `revision`, `reads`) | a device the hub recorded within `seen.within` (30 days by default), on a published build, that writes a tag or revision this registry cannot read |

```ts example
import { Deployment, Model, Registry } from "causalog"
import { Schema as S } from "effect"

import type { DateTime, Effect, FileSystem } from "effect"

const library = Registry.define({
  Catalog: { BookAdded: { payload: { title: S.String }, oneFactPer: ["title"] } },
})
const Library = Model.make("Library", { events: library, commands: [], queries: [], rules: [] })

/** The manifest the last deploy kept (`Deployment.manifest`, decoded with `Deployment.Manifest`). */
declare const previous: Deployment.Manifest
/** The registries the hub recorded for devices seen since `since`: the hub's `Sync.recentRegistries({ since })`. */
declare const recorded: (since: DateTime.Utc) => Effect.Effect<ReadonlyArray<Deployment.SeenDeviceRegistry>>

// Needs a `FileSystem` (`NodeFileSystem.layer` on Node) for the lock and the baseline.
export const findings: Effect.Effect<
  ReadonlyArray<Deployment.Finding>,
  Deployment.LockUnreadable | Deployment.BaselineUnreadable,
  FileSystem.FileSystem
> = Deployment.check(Library, {
  lock: "./Library.lock.json",
  domains: { baseline: "./Library.domains.txt" },
  previous,
  devices: { recorded, published: [previous.registry.fingerprint], seen: { within: "30 days" } },
})
```

The lock and the baseline are read by path through Effect's `FileSystem`. A file that is absent or does not parse
fails the check with `LockUnreadable` or `BaselineUnreadable`, naming its `path`, rather than passing: the gate
never passes on what it could not read. A failure of `devices.recorded` fails it too. Inside an Alchemy stack,
`Causalog.Gate` cannot fail with a typed error while it computes its inputs, so each of these fails the deploy as a
defect, not as a `DeployRefused`, and the stack records nothing.

The manifest is the boundary between a deploy and the next (`version: 2`): its `registry` holds the fingerprint and
the description `Registry.incompatibilities` compares. `migrate.ts` reads the manifest kept at `DEPLOYED_MANIFEST` as
`previous` (step 1 above), and writes the new one there once the schema is applied.

The `causalog` commands run the same gate, the schema and the rest against any Postgres: see [With the causalog
commands](#with-the-causalog-commands) above.
