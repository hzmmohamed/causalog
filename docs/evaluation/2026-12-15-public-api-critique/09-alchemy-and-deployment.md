# Alchemy and deployment: `@causalog/alchemy` and the core's `Deployment`

Read at `bfffa9d5`. Part of [the public API critique](../2026-12-15-public-api-critique.md).

| Package | Entry | Exports (from `api/*.api.md`) |
|---|---|---|
| `@causalog/alchemy` | `.` | 17: `StoreSchema`, `StoreSchemaResource`, `StoreSchemaProvider`, `gate`, `check`, `failures`, `GateResource`, `GateProvider`, `GateFailed`, `providers`, and seven types |
| `@causalog/alchemy` | `./Cloudflare` | 11: `postgres`, `serve`, `commitTokenHeader`, and eight types |
| `@causalog/alchemy` | `./Testing` | **0** |
| `causalog` | `.` | the namespace `Deployment`: `manifest`, `diff`, `queryFingerprint`, schemas `Manifest`, `StoreManifest`, `QueryManifest`, types `Change`, `ManifestOptions` |

## "Alchemy integration in every module": what is true

Alchemy touches exactly one package, and inside it one file. `packages/alchemy/src/internal/alchemy.ts`
re-exports the 16 pinned Alchemy symbols; `pnpm alchemy-imports` (`scripts/alchemy-imports.ts`) fails CI on an
Alchemy import, dependency or built reference anywhere else (DR-09, `docs/decisions/2026-12-deployment-boundary.md`
§1 and §4). So the accurate sentence is the opposite of the task's: **no module integrates with Alchemy; one
package adapts to it**. What every module does instead is take values and clients, so that the one package can
wrap it. Of the planned wrappers (`alchemy-integration.md` §3.2 lists `Graph.StoreSchema`,
`StorageClassLayout`, `Materialisation`, `UnitLayout`, `AccessPolicies`, `RelationIndex`, `gate`; `GraphAws.*`;
`GraphCloudflare.units · hyperdrive · wake · drain · serve · archive · blobs · identity`; `GraphTest.stack`,
`conformance`), 0.1 ships four: `StoreSchema`, `gate`, `Cloudflare.postgres`, `Cloudflare.serve`.

Per package, how it reaches a deploy:

| Package | What the Alchemy package wraps | State |
|---|---|---|
| `causalog` (registry, model) | `Registry.fingerprint`, `Registry.describe`, `Registry.evolution`, `DomainLint` in `gate` | shipped |
| `causalog` (`Deployment`) | nothing: `StoreSchema` builds its props itself | the manifest has no consumer (finding 2) |
| `@causalog/postgres` | `postgresStoreSchema`, `applyStoreSchema` in `StoreSchema`; `Postgres.layer` in `Cloudflare.postgres` | shipped |
| `@causalog/api` | `Http.layer`, `Api.layerHttp`, `Ai.toMcp` in `Cloudflare.serve` | shipped, by copying internals (07-surfaces, finding 7) |
| `@causalog/testing` | `Lock` in `gate` | shipped; a testing package is a peer of a deploy package (finding 6) |
| `@causalog/sqlite`, `@causalog/kv`, `@causalog/sync`, `@causalog/atom`, `@causalog/auth-oidc` | nothing | not started |

The boundary is the right design and it is enforced by a script, which is better than most libraries manage.
The findings below are about the surface the one package shows, and about the core's half of the boundary.

## What reads well

- **The stack reads as a deploy plan.** `examples/company/alchemy.run.ts:22-29`:

  ```ts
  const gate = yield* Graph.gate(Company)
  yield* Graph.StoreSchema("events", { model: Company, url: …, devUrl: …, store: { tableName }, gate })
  ```

  "The gate, then the schema, applied only after the gate." Passing `gate` into `StoreSchema` to order them is
  Alchemy's own idiom (an output as an input), used well.
- **`GateFailed`'s message is the best error in the repository**: the model's name and every finding on its own
  line, each naming the tag, key or rule and what stored data it would strand
  (`packages/alchemy/src/Gate.ts:393-400`, `packages/causalog/src/Registry.ts:381-440`).
- **`check` is a plain function** returning data, with no Alchemy in its signature, as DR-09 §1.4 asks.
- **`Cloudflare.serve`** is the one-call server `@causalog/api` lacks: three surfaces, the request context, the
  store per request, the commit token header.
- **`Deployment.diff`** returns tagged changes (`{ _tag: "QueryChanged", query, from, to }`), not strings.
- **The doc comment on `postgres`** explains the one thing nobody would guess: the Layer goes to each handler,
  not to construction, because a workerd socket belongs to the request that opened it.

## What does not

### 1. Three casings for one kind of thing, and the import alias is a retired name

```ts
import * as Graph from "@causalog/alchemy"                  // examples/company/alchemy.run.ts:11
import * as GraphCloudflare from "@causalog/alchemy/Cloudflare"   // examples/company/src/Api.ts:14

Graph.StoreSchema("events", { … })    // a Resource: PascalCase, takes an id
Graph.gate(Company, { … })            // also a Resource: camelCase, no id (it invents `${model.name}Gate`)
Graph.check(Company)                  // a plain function
Graph.failures(olds, news)            // a plain function
Graph.providers()                     // Alchemy's convention, correct
```

- Alchemy names a resource constructor in PascalCase with an id first (`Cloudflare.Hyperdrive.Connection("CompanyDb",
  {…})`, `examples/company/src/Db.ts:45`; `export const Connection = Resource<Connection>("Cloudflare.Hyperdrive")`
  in `@alchemy.run/cloudflare/src/Hyperdrive/Connection.ts:306`). `StoreSchema` follows it; `gate` does not,
  though `GateResource` is a `Resource` exactly as `StoreSchemaResource` is. Two models in one stack, or one
  model gated twice, cannot choose the id.
- Every other package exports a named namespace (`import { Postgres } from "@causalog/postgres"`,
  `import { Api } from "@causalog/api"`). This one exports loose lowercase names meant for `import * as Graph`.
  Auto-import gives `import { check, failures, gate } from "@causalog/alchemy"`, and `check(Company)` and
  `failures(a, b)` then say nothing at the call site.
- `Graph`, `GraphCloudflare`, `GraphTest`: the alias is what is left of `graph-eventstore` (DR-74 renamed the
  library). It is in the package's own doc comments, the guide (`docs-site/guide/deploying.md:40-41,119`) and
  the example. `effect` exports a module named `Graph` (`effect/Graph.ts`), so the alias shadows a real Effect
  import in any file that wants both.
- Each resource has three exported names (`StoreSchema`, `StoreSchemaResource`, `StoreSchemaProvider`) where
  Alchemy uses one name for the value and the type plus `…Provider`.

### 2. The manifest is "the boundary" and nothing crosses it

DR-09 §1.5: "The manifest is the boundary. `Deployment.manifest(model)` … The Alchemy package turns it into
resources; any other tool can read the same data." In the code, `Deployment.manifest` and `Deployment.diff` are
called by one test (`packages/postgres/src/test/Deployment.test.ts`) and by nothing else: not `StoreSchema`,
which assembles the same four store fields and the fingerprint by hand (`packages/alchemy/src/StoreSchema.ts:98-112`),
not `gate`, not the guide (no page mentions `Deployment`). Its doc comment shows a call
(`Deployment.manifest(Company, { store: postgresStoreSchema(options) })`) that no example makes.

So the core's root entry, which DR-71 limits to "what a model author uses", carries a namespace with three
schemas and a fingerprint function that no user and no first-party package calls. An agent that finds
`Deployment` at the root will reasonably believe deploying goes through it.

Inside it: `manifest` takes `{ store: { table, ddlHash, layout, syncTable } }`, a structural copy of
`PostgresStoreSchema`; `queries` is documented as "every query the model exposes" while it lists every query of
the model (exposure is the `Api`'s); `diff(a, b)` names its arguments `a` and `b` where `gate`'s sibling
`failures(olds, news)` uses Alchemy's `olds`/`news` and `Registry.evolution(previous, next)` uses a third pair.

### 3. The gate is the deploy step a user without Alchemy cannot run

DR-09 §1.4: "Every deploy step is a core function first… A user who rejects Alchemy loses nothing but the
orchestration." The guide says otherwise, in its own words:

> What 0.1 does not have yet: a command line for this path. The pre-deploy gate is `Graph.check(model)` in
> `@causalog/alchemy`, a plain function, but that package needs Alchemy installed
> (`docs-site/guide/deploying.md:119-120`)

`check` and `failures` import nothing from Alchemy. They sit in `Gate.ts` beside the resource, so reaching them
means installing `alchemy` and `@causalog/testing` (peers) and loading `./internal/alchemy.js`. The getting-started
"without Alchemy" path (`examples/getting-started/src/migrate.ts`) therefore applies a schema with no registry
evolution check in front of it: the path the docs offer first is the one without the safety check.

### 4. Findings are strings

```ts
readonly findings: ReadonlyArray<string>                  // GateProps, packages/alchemy/src/Gate.ts:91
findings: [`rule lock: no lock file at ${path}; write it with ${Lock.UPDATE_ENV}=1 outside CI`]   // :128
```

Four checks produce prose with a prefix (`rule lock:`, `domain lint:`, `registry skew:`, `registry evolution:`).
The sources are tagged data (`Registry.Incompatibility`, `Lock.compare`'s failures, `DomainLint` findings) and
`Deployment.diff` returns tagged data, but the gate flattens them. A caller that wants "fail on evolution, warn
on lint", or an agent deciding what to fix, has to parse English. The first message also tells the reader to
set an environment variable (`UPDATE_VERIFY_LOCK=1`, from `Lock.UPDATE_ENV`) rather than name a command, and does
not say which test run reads it.

A read failure is also turned into a finding (`Effect.catch(… => Effect.succeed([…]))`, `Gate.ts:135,143,173`),
so `check` has type `Effect<GateProps>` with no error channel, and "the lock file is unreadable" and "a rule
was weakened" are indistinguishable to code.

### 5. Resource type names and the header still say `GraphEventStore`

```ts
export const GateResource = Resource<GateResource>("GraphEventStore.Gate")                 // Gate.ts:103
export const StoreSchemaResource = Resource<StoreSchemaResource>("GraphEventStore.StoreSchema")  // StoreSchema.ts:77
export const commitTokenHeader = "graph-commit-token" as const                              // Cloudflare.ts:110
```

A resource's type string is written into every stack's state file. After the first user deploys, renaming it
is a state migration for them. This is the one rename leftover whose cost grows with time, and DR-25 already
decided the neutral header names (`x-causalog-rpc`, `causalog.sync.*`).

### 6. A deploy package that needs the testing package

`gate` imports `Lock` from `@causalog/testing/laws` (`Gate.ts:31`), so `@causalog/testing` is a peer dependency
of `@causalog/alchemy` (`packages/alchemy/package.json`) and is bundled into whatever runs the stack. The rule
lock is a deploy artifact (a file compared at plan time); only *writing* it needs the explorer. Reading and
comparing a lock belongs with `Registry.evolution` and `DomainLint`, in the core, or the split says "to deploy,
install the test suite".

### 7. Signatures that reference types the package does not export

`GateOptions.devices.seen` returns `ReadonlyArray<SeenDeviceRegistry>` (`Gate.ts:59`). `SeenDeviceRegistry`,
`RECENTLY_SEEN_DAYS` and `skewFindings` are exported from `Gate.ts` and not from `index.ts`
(`packages/alchemy/src/index.ts:29-39`), so a user cannot annotate the function they must write. The same
option takes `since: number` (epoch milliseconds) and `days?: number` where the rest of the stack, and Effect,
use `DateTime` and `Duration.Input`.

### 8. `Cloudflare.postgres`: a name that says the database, a result that is an Effect of a Layer

```ts
const store = yield* GraphCloudflare.postgres(yield* CompanyDb, { registry: company, tableName })
const api = yield* GraphCloudflare.serve(CompanyApi, { store, context: courierFromHeader })
return { fetch: api.fetch }                                   // examples/company/src/Api.ts:29-31
```

- `postgres(connection, options)` returns `Effect<Layer<…>>`. Effect's name for a Layer is `layer…`; the store
  packages already use `Postgres.layer(registry, options)`. Here the registry is *inside* the options
  (`{ registry, tableName }`), there it is the first argument: one concept, two positions, in two packages that
  are used in the same file.
- `WorkerPostgresOptions` offers `live?: false` and `migrate?: false` (`Cloudflare.ts:39-42`): options whose
  only legal value is the default. They exist to make `{ live: true }` a type error, but completion offers them
  as if they were choices.
- `serve`'s option for the middleware is `context`; in `@causalog/api` the same thing is
  `Api.withRequestContext(api, context)` and its type is `RequestContext`; here the type is
  `WorkerRequestContext`. `ServeOptions<P, R, S, SE, SR>` has five type parameters that surface in every error.
- `Served` is `{ fetch }` with `fetch` an `Effect`, not a function: `return { fetch: api.fetch }` works because
  Alchemy's Worker takes an Effect, but the name `fetch` promises `(request) => Promise<Response>` to anyone who
  knows the web platform, which `Api.toWebHandler(…).fetch` (same word, sibling package) really is.

### 9. An empty published entry point

`@causalog/alchemy/Testing` is in `exports`, builds to `dist/Testing.js`, appears in the API report with a
table of zero rows, and contains `export {}` (`packages/alchemy/src/Testing.ts`). What it costs:

- an agent that lists the package's entry points sees `./Testing`, imports `GraphTest.stack` because the doc
  comment and `alchemy-integration.md` name it, and gets "has no exported member";
- it reserves a name before the shape is known, so `stack` and `conformance` are half-decided by a comment;
- it is one more row in every tool that walks `exports` (the API report, `dist-smoke`, `pack-smoke`), for nothing.

Adding an entry point later is not a breaking change. Removing a wrong one is.

### 10. Subpath casing differs from every other package

`@causalog/alchemy/Cloudflare`, `/Testing` (PascalCase, Alchemy's convention: `alchemy/Provider`,
`@alchemy.run/cloudflare/Hyperdrive`) against `causalog/store`, `causalog/memory`, `@causalog/sync/hub`,
`@causalog/sync/device`, `@causalog/testing/laws`, `@causalog/api/cli` (lowercase). Following the host
ecosystem is defensible; it should be a stated rule, because an agent that has seen five lowercase subpaths
will type `@causalog/alchemy/cloudflare`, and on a case-sensitive resolver that is "module not found".

## Proposed shape

### The stack (findings 1, 5, 9, 10)

```ts
// before
import * as Graph from "@causalog/alchemy"
import * as GraphCloudflare from "@causalog/alchemy/Cloudflare"
const gate = yield* Graph.gate(Company, { lock: "./Company.lock.json" })
yield* Graph.StoreSchema("events", { model: Company, url, gate })
providers: Layer.mergeAll(Cloudflare.providers(), Graph.providers())

// after
import * as Causalog from "@causalog/alchemy"            // or: import { Gate, StoreSchema, providers }
import * as CausalogCloudflare from "@causalog/alchemy/Cloudflare"
const gate = yield* Causalog.Gate("gate", { model: Company, lock: "./Company.lock.json" })
yield* Causalog.StoreSchema("events", { model: Company, url, gate })
providers: Layer.mergeAll(Cloudflare.providers(), Causalog.providers())
// resource types "Causalog.Gate", "Causalog.StoreSchema"; header "causalog-commit-token"
// `Gate` and `StoreSchema` are each the value and the type (Alchemy's own pattern); `…Provider` stays
// no "./Testing" entry until it has an export
```

### The gate without Alchemy (findings 2, 3, 4, 6)

Move the check into the core's `Deployment`, give it tagged findings, and make the manifest what it reads and
what the resources store, so the namespace has a job:

```ts
// before: needs alchemy and @causalog/testing installed
import * as Graph from "@causalog/alchemy"
const props = yield* Graph.check(Company, { lock: "./Company.lock.json" })
const problems = Graph.failures(deployed, props)          // string[]

// after: core only
import { Deployment } from "causalog"
const next = Deployment.manifest(Company, { store: postgresStoreSchema({ tableName }) })
const findings = yield* Deployment.check(Company, { previous: deployedManifest, lock, domains, devices })
//   ReadonlyArray<
//     | { _tag: "RegistryIncompatible"; incompatibility: Registry.Incompatibility }
//     | { _tag: "RuleLockBroken"; rule: string; detail: string }
//     | { _tag: "DomainLintFinding"; … } | { _tag: "RegistrySkew"; fingerprint; tag; revision } >
//   fails (typed) with LockUnreadable | BaselineUnreadable: not a finding
yield* Deployment.gate(Company, { … })    // check, failing with GateFailed { findings } when any is fatal
```

`Causalog.Gate` in the Alchemy package becomes the thin wrapper DR-09 describes (the diff, the stored
manifest), and `examples/getting-started/src/migrate.ts` gains one line before `applyStoreSchema`. The manifest
carries the registry *description* (it must, for evolution), which today only `GateProps` holds. `Lock.parse`,
`Lock.compare` and `Lock.hash` move to the core; `Lock.of` (which explores) stays in `@causalog/testing`.

### The Worker (finding 8)

```ts
// before
const store = yield* GraphCloudflare.postgres(yield* CompanyDb, { registry: company, tableName })
const api = yield* GraphCloudflare.serve(CompanyApi, { store, context: courierFromHeader })
return { fetch: api.fetch }

// after: registry first, as Postgres.layer takes it; names that say Layer and Effect
const store = yield* CausalogCloudflare.layerPostgres(company, yield* CompanyDb, { tableName })
const fetch = yield* CausalogCloudflare.serve(Api.withRequestContext(CompanyApi, courierFromHeader), { store })
return { fetch }
```

`serve` takes an `Api` that already has its request context (one spelling of the middleware, the `@causalog/api`
one); the Worker request is reachable inside it as the `HttpServerRequest` service, which is how `serve`
implements `WorkerRequest` today. `live` and `migrate` leave `WorkerPostgresOptions`.

## Ideas

| Id | Idea | Cost | Breaks API? | Confidence | Finding |
|---|---|---|---|---|---|
| AL-1 | Resource type strings `Causalog.Gate`, `Causalog.StoreSchema`; header `causalog-commit-token`; before any user state exists | S | yes (state) | high | 5 |
| AL-2 | `Gate("id", { model, … })` as a PascalCase resource with an id; `Gate`/`StoreSchema` as value and type | S | yes | high | 1 |
| AL-3 | Documented alias `Causalog` / `CausalogCloudflare` (no `Graph*`); or a named namespace export like the other packages | S | docs only | high | 1 |
| AL-4 | Remove the `./Testing` entry until it exports something | S | yes (nominal) | high | 9 |
| AL-5 | Export `SeenDeviceRegistry`; `devices.since` as `DateTime`/`Duration.Input` | S | partly | high | 7 |
| AL-6 | `layerPostgres(registry, connection, options)`; drop `live`/`migrate` from its options | S | yes | med | 8 |
| AL-7 | `serve(api, { store })` takes an `Api` with its request context; `WorkerRequestContext` goes | M | yes | med | 8 |
| AL-8 | State the subpath casing rule (Alchemy package follows Alchemy), or lowercase it | S | yes if changed | low | 10 |
| DP-1 | `Deployment.check` / `Deployment.gate` in the core, with tagged findings and a typed error channel | M | additive (then yes for `Graph.check`) | high | 3, 4 |
| DP-2 | The manifest holds the registry description and is what `Gate`/`StoreSchema` store and diff; or `Deployment` leaves the root entry | M | yes | med | 2 |
| DP-3 | `Lock.parse`/`compare`/`hash` in the core; `@causalog/testing` no longer a peer of the deploy package | M | yes | med | 6 |
| DP-4 | One pair of names for "deployed" and "wanted" across `diff`, `failures`, `evolution` (`previous`, `next`) | S | no (parameter names) | high | 2 |
| DP-5 | Fix `Manifest.queries`' comment ("every query of the model") or make it the exposed ones | S | no | high | 2 |
| DP-6 | A guide page for the gate without Alchemy, once DP-1 exists | S | no | high | 3 |

## Where the shipped API diverges from `target-api.md`

| `target-api.md` §9 | Shipped | Note |
|---|---|---|
| `Alchemy.app("company", function* () { … })` | `Alchemy.Stack("Company", { providers, state }, Effect.gen(…))` | Alchemy's API moved; the sketch is stale |
| `yield* GraphEventStore("company", { model, host, placement, api })`: one resource | `Graph.gate` + `Graph.StoreSchema` + a user-written `Cloudflare.Worker` class calling `GraphCloudflare.postgres` and `serve` | four pieces; fair for 0.1 (no object host yet), but the one-resource promise is the headline of §9 |
| `Deploy.postgres({ model, store, placement })`, `Deploy.singleNode({ model, store })` | nothing; `applyStoreSchema` + `Http.layer` by hand (`examples/getting-started/src/migrate.ts`, `server.ts`) | no `Deploy` namespace exists; `Deployment` is the manifest only |
| `Placement.auto({ … })`, `causalog footprints --model` | not built | later, on evidence |
| profile 0: "one Cloudflare Worker serving CompanyApi over Neon Postgres" | shipped and smoke-tested (DEP01) | matches |
| §5: `Postgres.layer({ registry, url, drivers })` | `Postgres.layer(registry, options)`; `GraphCloudflare.postgres(connection, { registry, … })` | two argument orders (finding 8) |

## Not verified

- I did not run `alchemy dev` or a deploy; findings about state (resource type strings) follow from how
  Alchemy's `Resource<T>("Type")` is used in `@alchemy.run/cloudflare`, not from inspecting a state file.
- That `@causalog/testing` ends up in a Worker bundle (finding 6) is not checked; `Gate.ts` is only imported by
  the stack file, so it probably does not. The peer dependency is certain.
- Whether Alchemy at beta.88 allows a resource value and its type to share one exported name with a separate
  props-building wrapper (AL-2) is inferred from `Hyperdrive.Connection`; `StoreSchema` builds props from a
  model first, which may be why the two names exist.
- The planned-wrapper list is from `alchemy-integration.md` §3.2 as grepped, not read in full.
