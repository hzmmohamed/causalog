# @causalog/alchemy

Alchemy resources and Layers for causalog. It is the only package of the repository that imports
[Alchemy](https://alchemy.run), and inside it only `src/internal/alchemy.ts` does (DR-09,
[`docs/decisions/2026-12-deployment-boundary.md`](../../docs/decisions/2026-12-deployment-boundary.md));
`pnpm alchemy-imports` enforces both.

Entries: `.` (deploy-time constructs, L07), `./Cloudflare` (the Worker's Postgres Layer, L05a, `serve`, L13, `drain`, C13, and `unit`, L09)
and `./Aws` (the Postgres store on a Lambda function and the wake's queues, L05b, and the drain on them, L06). Peers: `causalog`,
`@causalog/postgres`, `@causalog/api`, `@effect/sql-pg`, `pg`, `effect`, `alchemy` and, for `./Cloudflare`,
`@alchemy.run/cloudflare`, for `./Aws`, `@alchemy.run/aws`, in the range [`COMPATIBILITY.md`](COMPATIBILITY.md)
lists as tested. Each of the two is needed only by its entry. `./Cloudflare` also peers on `@causalog/do` and
`@causalog/sqlite`, and, for a unit that syncs, on `@causalog/sync`.

The subpaths follow Alchemy's casing, as its own do (`alchemy/State`, `@alchemy.run/cloudflare/Access`):
`./Cloudflare` and `./Aws`, imported beside Alchemy's `Cloudflare` and `AWS`. Every other subpath of causalog's
packages is lowercase (`causalog/store`, `@causalog/testing/store`).

```sh
npm install causalog @causalog/alchemy @causalog/postgres @causalog/api effect @effect/sql-pg pg alchemy
npm install @alchemy.run/cloudflare        # for ./Cloudflare
npm install @alchemy.run/aws               # for ./Aws
```

Coding agents: read `node_modules/causalog/AGENTS.md` first (the rules of the API, a complete model, the
mistakes it prevents).

## The root entry: `Causalog.StoreSchema` and `Causalog.Gate`

```ts example
// alchemy.run.ts
import * as Alchemy from "alchemy"
import { Effect, Redacted, Schema as S } from "effect"
import { Model, Registry } from "causalog"
import * as Causalog from "@causalog/alchemy"

const events = Registry.define({
	Shipping: { PackageRegistered: { payload: { ref: S.String }, oneFactPer: ["ref"] } },
})
const PackageRegistered = Model.kit(events).Command.record("PackageRegistered", { offline: true })
const Company = Model.make("Company", { events, commands: [PackageRegistered], queries: [], rules: [] })

const databaseUrl = Redacted.make(process.env["DATABASE_URL"] ?? "postgres://postgres@localhost:5432/company")

export default Alchemy.Stack(
	"Company",
	{ providers: Causalog.providers(), state: Alchemy.localState() },
	Effect.gen(function* () {
		const gate = yield* Causalog.Gate("CompanyGate", {
			model: Company,
			lock: "./Company.lock.json", // the rule lock (Verify.model's `lock`)
			domains: { baseline: "./Company.domains.txt" }, // the domain lint's baseline
		})
		yield* Causalog.StoreSchema("events", { model: Company, url: databaseUrl, gate })
	})
)
```

- **`Causalog.Gate(id, { model, lock?, domains?, devices? })`** fails the plan, before anything is applied, with the
  core's `Deployment.DeployRefused` and its tagged findings: a locked rule deleted, weakened or downgraded
  (`RuleLockBroken`); a domain-lint finding the baseline does not accept (`DomainLintUnaccepted`); a registry that cannot
  read what the last deploy's registry wrote (`RegistryIncompatible`: a tag removed, a revision lowered, a backlink key
  or target removed); or, with `devices`, a recently seen device the new registry would strand (`DevicesStranded`). It is
  a Resource because it reads back the deployed registry. The checks are the core's `Deployment.check(model, options)`,
  which runs them without Alchemy (`docs-site/guide/deploying.md`, "The gate without Alchemy"). Inside a stack, a
  lock or baseline file that cannot be read, or a failing `devices.recorded`, fails the deploy as a defect (its
  `LockUnreadable`, `BaselineUnreadable` or the hub's error), not as a `DeployRefused`, and nothing is recorded.
  The id is where the stack keeps the registry the next deploy is checked against: keep it from one deploy to the
  next, since a gate under a new id has no previous registry and skips the evolution check once. A stack deployed
  before the gate took an id recorded it as `` `${model.name}Gate` `` (`"CompanyGate"` here): pass that id to keep it.
- **`Causalog.StoreSchema(id, { model, url, devUrl?, store?, gate? })`** applies the Postgres store's layout
  (`Postgres.migrate` from `@causalog/postgres`) over the migration connection, from the deploying machine;
  the services then check the layout (`layout: "check"`) or trust it (`Postgres.layerServerless`). Its props are the deployment manifest's store fields and the registry
  fingerprint, so a deploy with nothing changed plans nothing. A deploy by an older library over a newer layout fails
  with `StoreLayoutTooNew`, naming both versions. Deleting it keeps the tables. Under `alchemy dev` (the local
  provider) it applies over `devUrl` when given, else `url`.

## `Causalog.Materialisation`: warm queries filled by the deploy

```ts example
// alchemy.run.ts
import * as Alchemy from "alchemy"
import { Effect, Redacted, Schema as S } from "effect"
import { Materialize, Model, Registry } from "causalog"
import * as Causalog from "@causalog/alchemy"

const events = Registry.define({
	Shipping: { PackageRegistered: { payload: { ref: S.String }, oneFactPer: ["ref"] } },
})
const { Query, Filter } = Model.kit(events)
const Registered = Query.make("Registered", {
	description: "How many packages were registered.",
	params: {},
	sources: () => Filter.tag("PackageRegistered"),
	fold: (f) => f.count(),
	materialize: Materialize.alwaysWarm(),
})
const Company = Model.make("Company", { events, commands: [], queries: [Registered], rules: [] })

const databaseUrl = Redacted.make(process.env["DATABASE_URL"] ?? "postgres://postgres@localhost:5432/company")

export default Alchemy.Stack(
	"Company",
	{ providers: Causalog.providers(), state: Alchemy.localState() },
	Effect.gen(function* () {
		yield* Causalog.StoreSchema("events", { model: Company, url: databaseUrl })
		// Filled to the store's head before the deploy returns; its progress is printed as it goes.
		const registered = yield* Causalog.Materialisation("Registered", {
			model: Company,
			query: Registered,
			schema: "warm",
			url: databaseUrl,
		})
		return { registered: registered.head }
	})
)
```

- **`Causalog.Materialisation(id, { model, query, schema, url, store?, timeout?, runOn? })`** fills an
  `alwaysWarm` query's tables in `schema` to the store's head before the deploy returns (`Backfill.run` of
  `@causalog/projection-hosting`, over `url` from the deploying machine), printing `<query>: <checkpoint> of <head>
  events` as it goes. Its attributes are `{ query, fingerprint, head }`. `{ projector, url }` fills a declared
  projector instead, and replays it when its `.version` changes.
- A deploy with nothing changed plans nothing; a changed fold fills the new generation of tables, keeps the previous
  one (a rollback finds it filled) and drops the one before. Removing the resource drops the generations it holds; a
  declared projector's tables stay.
- A fill that runs out of `timeout` (30 minutes) fails with `MaterialisationIncomplete`, naming the query, its
  checkpoint and the head (with `runOn`, before any slice answered, it says those are unknown); the next deploy
  goes on from there, and no event is applied twice.
- The props are plain data: the query's name and fingerprint, the schema and `url` as a `Redacted`. Alchemy writes a
  `Redacted` in the clear in its state unless the state store encrypts it. The query and the model stay in the
  deploying process, so construct the resource in the stack's program.
- `runOn: { invoke, slice }`, with no `url`, fills in slices on a function inside the database's network
  (`CausalogAws.serveBackfill` answers them): a failed slice is retried, the third failure in a row fails the apply,
  and an interrupted deploy starts no further slice.

## `./Cloudflare`

`layerPostgres(registry, connection, options?)` (L05a): the Postgres store of `registry` in a Worker over Hyperdrive
(DR-19). Run it in
the Worker's construction phase: it binds the Hyperdrive connection and returns the store's Layer; provide that
Layer to each handler. The store is built per event (a workerd socket belongs to the event that opened it) as
`Postgres.layerServerless`: no LISTEN, no poll, no DDL; the layout is the deploy step's.

```ts
export default class Api extends Cloudflare.Worker<Api>()(
	"Api",
	{ main: import.meta.url, compatibility: { flags: ["nodejs_compat"] } },
	Effect.gen(function* () {
		const store = yield* CausalogCloudflare.layerPostgres(company, yield* CompanyDb)
		return { fetch: routes.pipe(Effect.provide(store)) }
	}).pipe(Effect.provide(Cloudflare.Hyperdrive.ConnectBinding))
) {}
```

`serve(api, { store })` (L13): the generated surfaces of a `@causalog/api` `Api` on one Worker
`fetch`: the HTTP endpoints and `/openapi.json`, the RPC group at `/rpc` (what `Api.clientHttp` calls) and the MCP
tools at `/mcp`; `http`, `rpc` and `mcp` move or turn off each one. The router is built once per isolate; `store`
(the Layer `layerPostgres` returns) is built per request, and a store that cannot be built answers by its cause: 503 with
`StorageUnreachable` or `StorageBusy` (retryable), 500 with no body otherwise. The services the commands' handlers read (the `Actor`) come from the `Api`'s own request
context (`Api.withRequestContext`), built per call; one that needs the Worker request reads `HttpServerRequest`. A command's response carries its commit token in the `causalog-commit-token` header.

```ts
// `Api` is the Worker class here, so `@causalog/api`'s namespace is imported as `CausalogApi`
// (`import { Api as CausalogApi } from "@causalog/api"`), as in examples/company.
export default class Api extends Cloudflare.Worker<Api>()(
	"Api",
	{ main: import.meta.url, compatibility: { flags: ["nodejs_compat"] } },
	Effect.gen(function* () {
		const store = yield* CausalogCloudflare.layerPostgres(company, yield* CompanyDb)
		const api = yield* CausalogCloudflare.serve(CausalogApi.withRequestContext(CompanyApi, courierFromHeader), { store })
		return { fetch: api.fetch }
	}).pipe(Effect.provide(Cloudflare.Hyperdrive.ConnectBinding))
) {}
```

`drain(model, { classes, budget?, projectors? })` (C13): the `process` function of
`Cloudflare.Queues.consumeQueueMessages`, for a queue of wake signals. A batch is one `Drain.run` (from
`@causalog/projection-hosting`) within `budget` (or the `Budget` in context) over the declared projectors of
`classes` that the batch's signals name; a message is acked when its projectors reached the head, retried when the run
left them behind, and acked with one warning naming its id when its body is not a wake signal. Provide the handler
`layerPostgres`'s Layer and a `SqlClient` on the projectors' database, both built per event (the client as
`PgClient.layer({ url })` over the Hyperdrive binding's `connectionString`). The projectors of a batch are stepped one
at a time, so a slow one can use up the budget and leave the others' messages to be retried. Leases, the long-running runtime and the feed
are not for a Worker.

[`examples/company`](../../examples/company) runs both under `alchemy dev`.

`unit(api, { epoch?, jurisdiction?, locationHint?, sync?, sockets? })` (L09): one unit on one Durable Object. It
declares one class, `<Model>Unit`, with SQLite storage, and forwards each request, once, to the one object named after
the model, inside `jurisdiction` and created near `locationHint` when given. The `Api` (`serve`'s surfaces) runs in the
object on the unit's store (`UnitStore.layer` of `@causalog/do`), opened on the first request after each wake and kept.
With `sync`, devices sync at `/sync` (`SyncHub.make` of `@causalog/do/sync`, loaded only then), authenticated by the
construction phase's `Authentication` service, the one service the object is given. With `sockets`, live clients
connect at `/events` (`Subscriptions`). An overloaded object answers 503 `StorageBusy`, an unreachable one 503
`StorageUnreachable`; the Worker never sends a request twice.

```ts
export default class Api extends Cloudflare.Worker<Api>()(
	"Api",
	{ main: import.meta.url, compatibility: { flags: ["nodejs_compat"] } },
	Effect.gen(function* () {
		const unit = yield* CausalogCloudflare.unit(CausalogApi.withAuthentication(CompanyApi, { provider }), { jurisdiction: "eu" })
		return { fetch: unit.fetch }
	})
) {}
```

## `./Aws`

`layerPostgres(registry, cluster, { connect?, ... })`: the Postgres store of `registry` on a Lambda function, over `RDS.Connect`. Run it
in the function's construction phase: it binds the cluster (an Aurora cluster, an RDS instance or a proxy; by its
secret unless `connect` says `{ auth: "iam", username }`) and returns the store's Layer; provide that Layer to each
handler. Each execution resolves the login once (an IAM token is minted per execution), opens its pool with it and
closes it at the end. The store is `Postgres.layerServerless`: no LISTEN, no poll, no DDL; the layout is the deploy
step's. Each append's signal goes to the `Wake` it is provided. Its
TLS is encrypted but does not verify the server's certificate (what `RDS.Connect`'s `sslmode=no-verify` means) unless
`tls: { ca }` gives the bundle to verify it against, the RDS one
(`https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem`). The client is built from the binding's
`ConnectionInfo` parts, not its url.

`wake(model, { interactiveTags, debounce? })`: the `Wake` over the model's queues, `Wake.fromSinks` with an
`SQS.QueueSink` on each. A signal with an `interactiveTags` tag goes to the INTERACTIVE queue at once; every other
goes to NEAR, debounced per instance (2 seconds unless given); every signal also goes to the ANALYTIC queue at once.
Build it once per instance, in the construction phase. `wakeQueues(model)` declares the queues: one per class
(INTERACTIVE, NEAR, ANALYTIC), each with a dead-letter queue, under logical ids from the model's name, so the writer's
wake and the drain's `consumeWakes` name the same queues. `fromSqs(event)` reads an
SQS batch back as `{ signals: [{ messageId, signal }], failed: [{ messageId }] }`; a body that is not a signal is a
failed item, not a failure.

```ts
export default class Writer extends AWS.Lambda.Function<Writer>()(
	"Writer",
	{ main: import.meta.url, functionUrl: true },
	Effect.gen(function* () {
		const { events } = yield* Database
		const store = yield* CausalogAws.layerPostgres(shipping, events.cluster, { connect: { secret: events.secret } })
		const wake = yield* Layer.buildWithScope(CausalogAws.wake(Shipping, { interactiveTags }), yield* Scope.make())
		return { fetch: record.pipe(Effect.provide(store), Effect.provideContext(wake)) }
	}).pipe(Effect.provide(Layer.mergeAll(AWS.RDS.ConnectHttp, AWS.SQS.QueueSinkHttp.pipe(Layer.provideMerge(AWS.SQS.SendMessageBatchHttp)))))
) {}
```

`consumeWakes(model, { projectors, services, budget?, margin? })`: subscribes the drain function to the three queues,
in its construction phase (with `AWS.Lambda.QueueEventSource` provided). The INTERACTIVE queue's batches are not
gathered and step the INTERACTIVE and NEAR projectors; NEAR's are gathered for up to 2 seconds, with the same
projectors; ANALYTIC's for up to a minute, and step every projector. There is no schedule: an idle model invokes
nothing and sends the database no query. Each batch builds `services` (the store and a `SqlClient` on the projectors'
database) and runs `drain` within `budget`, or within the invocation's remaining time less `margin` (3 seconds), which
`layerBudget({ margin? })` reads from Lambda's handler context. An empty batch builds nothing. `drain(model, {
classes, budget?, projectors? })` is one queue's handler: the Lambda SQS event in, the partial-batch response out, by
the Worker drain's rules (a message left behind is named in `batchItemFailures`; a body that is not a signal is
deleted, with one warning naming its id). The queues' visibility timeouts follow AWS's advice for a drain function
whose timeout is at most 60 seconds: six times that plus the batching window (6 minutes, 6 minutes 2 seconds for NEAR,
7 minutes for ANALYTIC). They are fixed, since the writer and the stack declare the same queues without knowing the
drain's timeout. A longer timeout means a batch whose function crashed or timed out waits up to that long before it is delivered again; in exchange, a batch Lambda throttles is not counted towards the dead-letter queue's 5 receives. A drain timeout above the visibility timeout is refused by AWS; one between
60 seconds and it risks a batch delivered again while it still runs.

```ts
export default class Drain extends AWS.Lambda.Function<Drain>()(
	"Drain",
	{ main: import.meta.url, timeout: Duration.seconds(60) },
	Effect.gen(function* () {
		const { events } = yield* Database
		const store = yield* CausalogAws.layerPostgres(shipping, events.cluster, { connect: { secret: events.secret } })
		const services = Layer.merge(store.pipe(Layer.provide(Wake.layerNone)), projectorsClient)
		yield* CausalogAws.consumeWakes(Shipping, { projectors, services })
		return {}
	}).pipe(Effect.provide(Layer.mergeAll(AWS.RDS.ConnectHttp, AWS.Lambda.QueueEventSource)))
) {}
```

`alarms(model, { notify?, age?, deadLetters? })`: six CloudWatch alarms in the stack, two per wake queue, returned in
the shape of `wakeQueues`. The queue's alarm fires when its oldest message has been over its age limit two minutes in
a row (1 minute for INTERACTIVE and NEAR, 3 for ANALYTIC, unless `age` says otherwise); the dead-letter queue's fires
on 1 message or more (`deadLetters` sets another count). SQS reports the age once a minute, so a limit under a minute
is refused. Missing data is not breaching; `notify` takes the ARNs (SNS topics) each alarm tells when it fires and
when it clears.

```ts
const alarms = yield* CausalogAws.alarms(Shipping, { notify: [topic.topicArn], age: { NEAR: "5 minutes" } })
```

`serveBackfill(model, { schema, projectors?, services, margin? })`: registers, in a function's construction phase,
the listener that answers `Causalog.Materialisation`'s `runOn` slices (`backfill(model, { schema, projectors? })` is
the listener alone). A slice request `{ _tag: "BackfillSlice", query, fingerprint, slice }` fills that warm query's
tables, or the declared projector's, for the slice's time less a margin (a quarter, at most 3 seconds), and answers
`{ _tag: "BackfillProgress", unit, checkpoint, head }`; a query the function does not hold, or one whose fingerprint
differs from the deploy's, answers `{ _tag: "BackfillRefused", query, message }` and changes nothing. Other events go
to the function's other listeners. Give the function a timeout a few seconds above the deploy's `runOn.slice`.

[`examples/aws`](../../examples/aws) is the whole stack: the network, the Aurora cluster, the queues, the alarms, the
writer, the drain, and the backfill function.
