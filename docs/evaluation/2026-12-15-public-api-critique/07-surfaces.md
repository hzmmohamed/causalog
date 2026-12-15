# Surfaces: `@causalog/api` and `@causalog/atom`

Read at `bfffa9d5`. Part of [the public API critique](../2026-12-15-public-api-critique.md).

| Package | Entry | Exports (from `api/*.api.md`) |
|---|---|---|
| `@causalog/api` | `.` | 12: namespaces `Api`, `Http`, `Ai`; classes `InvalidInput`, `ConflictRetryExhausted`; types `CommandRpc`, `QueryRpc`, `CommandResult`, `CommandFailure`, `Refusal`, `WireError`; function `httpStatusOf` |
| `@causalog/api` | `./cli` | 4: `main`, `layerNode`, `urlFromOutputs`, `MainOptions`; plus the bin `causalog` |
| `@causalog/atom` | `.` | 3: namespaces `QueryAtom`, `CommandAtom`; type `Client` |

The report counts namespaces as one export each. What a user actually meets is larger: `Api` has 8 functions and
18 types, `Http` 5 functions and 3 constants, `Ai` 4 functions and 2 constants.

Effect 4.2.1 import paths used and compared against (checked in `node_modules/effect/package.json`): `effect/http`
(`HttpRouter`, `HttpServer`, `HttpClient`), `effect/http-api` (`HttpApi`, `HttpApiBuilder`, `HttpApiEndpoint`,
`OpenApi`), `effect/rpc` (`Rpc`, `RpcGroup`, `RpcServer`, `RpcClient`, `RpcMiddleware`), `effect/ai` (`Tool`,
`Toolkit`, `McpServer`), `effect/reactivity` (`Atom`, `AtomRegistry`, `AtomRpc`, `AtomHttpApi`), `effect/cli`.
There is no `effect/unstable/*` in this version.

## What reads well

- **`Api.make(Model, { expose: { commands, queries } })`** (`examples/getting-started/src/api.ts:11`). Exposure by
  value, nothing by default (DR-10), and the type refuses a definition the model does not list. This is the best
  line in the package.
- **One definition, three surfaces, same failures.** The HTTP status comes from one catalogue (`httpStatusOf`),
  a refusal is the same tagged JSON over HTTP, RPC and MCP, and the docs table in `docs-site/guide/serve.md:14-18`
  says so in three rows.
- **The package stands on Effect's own types and does not wrap them.** `api.group` is an `RpcGroup`,
  `Http.toHttpApi` an `HttpApi`, `Ai.toToolkit` a `Toolkit`, the client an `RpcClient`. Someone who knows Effect
  can leave the package at any point.
- **MCP tool annotations are right**: queries `Readonly` + `Idempotent`, commands neither read-only nor
  destructive (`packages/api/src/Ai.ts:86-102`), and a failure is a tool result with `isError`, not a protocol
  error. An agent calling the tools gets the refusal's tag and message.
- **`QueryAtom`'s value** (`{ value, frontier, pendingLocal, lastSyncedAt, provisional }`,
  `packages/atom/src/QueryAtom.ts:37-58`) names what an offline UI needs, and read-your-writes between a
  `CommandAtom` and the query atoms of the same source needs no code from the user.
- **The CLI's exit codes** (0, 2 for a refusal, 1 otherwise) and `causalog describe` reading `/openapi.json` are
  what a script or an agent wants.

## What does not

### 1. Three sibling surfaces, three naming schemes; "HTTP" means two things

The functions that mount a surface on a router:

```ts
Http.layer(LibraryApi)        // the HTTP endpoints       packages/api/src/Http.ts:325
Api.layerHttp(LibraryApi)     // the RPC group, over HTTP packages/api/src/Api.ts:287
Ai.toMcp(LibraryApi)          // the MCP endpoint         packages/api/src/Ai.ts:177
Ai.mcpTools(LibraryApi)       // also a Layer             packages/api/src/Ai.ts:137
Ai.toolkitHandlers(LibraryApi)// also a Layer             packages/api/src/Ai.ts:121
```

All five return a `Layer`. Effect names a function that returns a Layer `layer…` (`RpcServer.layerHttp`,
`McpServer.layerHttp`, `HttpApiBuilder.layer`) and keeps `to…` for a conversion to a value (`HttpRouter.toWebHandler`,
`RpcServer.toHttpEffect`). `Ai.toMcp` breaks that; `Ai.mcpTools` and `Ai.toolkitHandlers` do not say what they are.

Worse, `Api.layerHttp` is the *RPC* surface and `Http.layer` is the *HTTP* surface. Asked to "serve the Api over
HTTP", an agent picks `Api.layerHttp` (it has both words), gets NDJSON RPC at `/rpc`, and `curl
/commands/LoanBook` answers 404. The same pair exists for `toWebHandler` (`Api.toWebHandler` is RPC,
`Http.toWebHandler` is HTTP, and MCP has none). The guide has to explain it in prose
(`docs-site/guide/serve.md:20-21`).

The namespace `Ai` is where MCP lives. It mirrors `effect/ai`, but nobody searching for "mcp" finds `Ai`, and
the namespace holds nothing else.

### 2. No one call serves an `Api`, except on Cloudflare

`target-api.md` §8 shows `Api.http(CompanyApi)`, `Api.mcp(…)`, `Api.client(…)`, `Api.cli(…)`. What shipped needs
this, found by trial (scratch snippet, tsgo):

```ts
const app = Layer.mergeAll(Http.layer(CompanyApi), Api.layerHttp(CompanyApi), Ai.toMcp(CompanyApi))
HttpRouter.toWebHandler(app.pipe(Layer.provide(Memory.layer(company))))
```

and it fails with:

```
error TS2345: Argument of type 'Layer<never, IllegalArgumentError, HttpRouter | Identifier>' is not assignable to
  parameter of type 'Layer<never, IllegalArgumentError, HttpRouter | Request<"Error", any> | …>'.
    Type 'Identifier' is not assignable to type 'HttpRouter | Request<"Error", any> | Request<"GlobalError", any> | …'
```

The missing service is the `Actor` (`ScanPackage` reads `Courier`). The message says `Identifier`. Nothing says
"wrap the Api with `Api.withRequestContext` or `Api.withAuthentication`". The one function that does compose all
three with the request context and the store is `serve` in `@causalog/alchemy/Cloudflare`
(`packages/alchemy/src/Cloudflare.ts:231`), which a Node host cannot use: `examples/getting-started/src/server.ts:20`
therefore serves only the HTTP surface, and the guide never shows RPC or MCP on Node.

### 3. The same failure has two names depending on where the command ran

`Commands.run` (in process) and the client of the same command fail with different classes for the same events
(scratch snippet, `const n: never = failure`):

| What happened | `Commands.run` (`packages/causalog/src/Commands.ts:48`) | `client.X(…)` (`packages/api/src/Rpc.ts:155`) |
|---|---|---|
| a requirement refused | `RequirementFailed` | `RequirementFailed` |
| the input did not decode | `Schema.SchemaError` | `InvalidInput` |
| a conflict outlived its retries | `OptimisticLockError` | `ConflictRetryExhausted` |
| storage failed | `PersistedStorageError` | `PersistedStorageError` (detail removed) |

`target-api.md` §4 says `ConflictRetryExhausted` "is the one public name… `OptimisticLockError` stays internal".
It did not: `OptimisticLockError` is a root export of `causalog`, and `ConflictRetryExhausted` and `InvalidInput`
live in `@causalog/api`. So `CommandAtom.make(cmd, { source: "local" })` and `CommandAtom.make(cmd, { source:
client })` have different error types, and a UI's error handler cannot be written once. An agent that learned
`catchTag("ConflictRetryExhausted")` from the serve guide writes dead code against `Commands.run`.

### 4. A refusal cannot be caught by its own name

Every refusal is `_tag: "RequirementFailed"` with the name in a field:

```ts
expect(refused.body).toMatchObject({
  _tag: "RequirementFailed", requirementName: "BookIsAvailable",
  errorTypeName: "BookAlreadyLoaned", message: "This book is on loan.",
})                                                   // examples/getting-started/test/serve.test.ts:32-37
```

So `Effect.catchTag("BookAlreadyLoaned", …)` does not exist; the caller writes
`catchTag("RequirementFailed", (e) => e.errorTypeName === "BookAlreadyLoaned" ? … : …)`. `Refusal<E>` narrows
`errorTypeName` in the type, which helps a human with an editor and nobody reading the wire. `errorTypeName` is
also the least guessable field name in the package: it is neither a type nor an error class; it is what
`refuse("BookAlreadyLoaned", …)` was given. `target-api.md` §4 promised `ScanPackage fails with Forbidden |
DeviceWasReturned | …`. (The shape belongs to the core's commands; it is listed here because the wire is where
every non-Effect client meets it. See the commands file for the proposal; the surface's part is AP-4.)

### 5. The types an editor shows are unreadable

Hovering a client call's failure (tsgo, the company example):

```
RpcClientError | CommandFailure<CommandsByName<readonly [CommandDefinition<DefinedRegistry<EventsOf<{ readonly
  Org: { readonly DepotOpened: { readonly payload: { readonly name: String; readonly city: String; }; readonly
  oneFactPer: readonly ["name"]; readonly description: "a depot's opening in a city"; }; readonly C…
```

The whole registry literal is inlined into every surface type, because `Api<M, CN, QN, P, PR>` carries the model
and `CommandFailure<CR, N>` is indexed by the command record. An agent reading a compiler error gets one
truncated line of registry and never reaches the union's members. The fix is a named alias per command
(`Api.FailureOf<typeof LoanBook>`) whose parameter is the definition, not the model.

### 6. `Api.Requirements` uses the library's own domain word for something else

"Requirement" is a decided vocabulary term (DR-C): a condition a command checks. `Api.Requirements<A>`
(`packages/api/src/Api.ts:143`) is the Effect services the handlers need, next to `Api.Services<CR, CN>`
(`:91`), which is almost the same thing before middleware. `ServeRequirements` repeats it in the Alchemy
package. Read aloud, "the Api's requirements" means the wrong thing. Effect's word is `Services`
(`Layer.Services`, `Effect.Services`).

### 7. The `Api` value exposes its plumbing

`Api<M, CN, QN, P, PR>` has public fields `procedures` and `watchers` (untyped
`(payload: unknown, request) => Effect<unknown, unknown, unknown>` maps, `packages/api/src/Api.ts:122-125`)
beside `group` and `handlers`. `@causalog/alchemy` reaches into them and rebuilds `handlers` by hand, copying
the body of `handlersOf` (`packages/alchemy/src/Cloudflare.ts:175-206`), and gets it subtly different: it drops
`watchers` from the rebuilt group, so on a Worker the `<name>.watch` RPCs have no handler. A public field that a
sibling package must copy code to use is not an API. What the Alchemy package needed is "run this after each
command's handler", which is a middleware.

### 8. A home-grown middleware where Effect has one

`Api.withRequestContext(api, (request) => Effect<Context<P>, RequestError, R>)` is a second middleware system
beside `RpcMiddleware` (`effect/rpc`) and `HttpApiMiddleware` (`effect/http-api`). It exists because one
function must serve RPC, HTTP and MCP, which is a good reason; the cost is that its vocabulary is its own:
`RequestContext` is a *function*, not a context; `Api.Request` shadows the global `Request` inside any file that
imports the namespace's type; and the Worker has a third near-copy, `WorkerRequestContext`
(`packages/alchemy/src/Cloudflare.ts:125`), with `ServeOptions.context` as a third spelling of "the middleware".
The stale `.uses` in five doc comments (`index.ts:6`, `Api.ts:17`, `Api.ts:141`, `Cloudflare.ts:120`,
`Cloudflare.ts:227`)
refers to a builder method DR-68 removed.

### 9. Construction errors that mislead or stop short

```ts
if (definition === undefined || definition !== given)
  throw new Error(`Api: the model has no command "${given.name}".`)      // packages/api/src/Api.ts:172-173
```

When the model *has* a command of that name but a different object (the company example builds `OpenCase` twice,
`makeOpenCase(false)` and `makeOpenCase(true)`, `examples/company/src/Company.ts:299-310`), the message says the
model has no such command, which is false. Neither message says what to do ("list it in `Model.make`'s
`commands`"). They are plain `Error`s thrown at module load, with no tag; `Model.make` throws a tagged
`ModelInvalid` for the same kind of mistake. At run time, storage failures are replaced by
`"The store is unavailable."` (`Rpc.ts:324`) and defects by `Effect.die("Internal error")` (`Rpc.ts:330`): right
for a public wire, but there is no switch for development, so a developer running the memory store locally gets
a 500 with no detail and must find the server log.

### 10. Wire and environment names still say "graph-eventstore"

DR-74 renamed the library and DR-25 set the header defaults to `x-causalog-rpc`. Still shipped:

| Where | Name |
|---|---|
| CLI environment (`packages/api/src/cli/Cli.ts:14-15`, `docs-site/guide/cli.md:22-24`) | `GES_URL`, `GES_TOKEN` |
| commit token header (`packages/alchemy/src/Cloudflare.ts:110`) | `graph-commit-token` |
| example (`examples/company/src/Db.ts:30`) | `GES_DATABASE_URL` |

These are public contract (scripts, CI files and proxies name them) and they freeze at 0.1. An agent told "the
library is causalog" will guess `CAUSALOG_URL`.

### 11. The bin is named after a package that does not ship it

`@causalog/api` ships the bin `causalog` (`packages/api/package.json:42-44`); the package named `causalog` ships
none. `npx causalog describe`, the first thing a person or an agent types, downloads the core and fails with
"could not determine executable to run". The guide knows (`npx -p @causalog/api causalog --help`,
`docs-site/guide/cli.md:11`), which is a sign the name is in the wrong place.

### 12. The CLI is generic where the target was typed

`target-api.md` §8: `Api.cli(CompanyApi)` giving `company scan-package --assignment … --shift …`. Shipped:
`causalog run ScanPackage --input '<json>'` against a URL (`packages/api/src/cli/Cli.ts:5-8`). The generic tool is
useful and needs no build; but the input is one opaque JSON flag, so `--help` cannot list a command's fields
(only `describe` can), and shell quoting of JSON is exactly what agents get wrong. `MainOptions.readFile` is a
Promise-returning function in an Effect API whose `layerNode` already provides a (no-op) `FileSystem`.

### 13. Atoms: `source` collides with the query's `sources`, and overloads hide the real error

```ts
const loans  = QueryAtom.make(OpenLoans, { book }, { source: "local", runtime })
const remote = QueryAtom.make(OpenLoans, { book }, { source: client })   // packages/atom/src/QueryAtom.ts:5-6
```

- A query's `sources` are filters (`Query.make(name, { sources, fold })`); an atom's `source` is a store or a
  client. Same word, adjacent lines, unrelated meanings.
- `source: "local" | Client` is a string-or-object union. With `"local"`, `runtime` is required; with a client it
  is required only if the client needs services. The overloads encode that, and when the runtime lacks a service
  the compiler reports the *last* overload (scratch snippet, the runtime has the store but no `Actor`):

  ```
  CommandAtom.make(AssignPackage, { source: "local", runtime })
  error TS2769: No overload matches this call. The last overload gave the following error.
    Type 'string' is not assignable to type 'Client'.
  ```

  The real cause (`Actor.Identifier` is not in the runtime) is not printed.
- `Client` is `{ [procedure: string]: (input: any) => unknown }` (`packages/atom/src/Source.ts:19`): any object
  passes, so a typo in a query name is `undefined is not a function` at run time
  (`options.source[`${query.name}.watch`]`, `QueryAtom.ts:147`).
- `make` returns a new atom on each call and the module comment tells the user to wrap it in `Atom.family`
  (`QueryAtom.ts:19-20`). Effect's own `AtomRpc` solves the same problem with a client class whose
  `.query(tag, payload)` and `.mutation(tag)` are families already (`effect/reactivity/AtomRpc.ts`).
- `lastSyncedAt` is always `Option.none()` (`QueryAtom.ts:103`; "no store records it yet"). A field that is
  never set reads as a bug to whoever renders it.
- The package imports `causalog/internal` for `ParamsOf`, `SyncStatus`, `LocalTagStats` and
  `AnyCommandDefinition`, and rebuilds the `SyncStatus` service tag from its string key
  (`QueryAtom.ts:76-81`). `@causalog/api` imports `ErrorCatalogue`, `describeQuery`, `InputEncodedOf` and
  `QueryRegistry` from the same entry. A third party cannot write a surface or a UI binding with the public
  API; the first-party ones cannot either.

### 14. Smaller things

- `httpStatusOf` is the one lowercase free function at the root of a package of namespaces; it belongs in `Http`.
- `CommandRpc`, `QueryRpc`, `CommandResult`, `CommandFailure` take `<CR, N>` (a command *record* and a name)
  while `QueryRpc` takes `<Q>` (the query). Two conventions in four sibling types.
- `Api.AnyModel`, `Api.Any`, `Api.Rpcs`, `Api.RpcsOf`, `Api.Services`, `Api.Requirements`,
  `Api.WithRequestContext`, `Api.QueryName`, `Api.QueryOf`: nine helper types on the namespace a user imports to
  call `make`. Completion on `Api.` shows more types than functions.
- `Http.Options` holds only OpenAPI document fields (`title`, `version`, `description`); `Http.commandsGroup`,
  `Http.queriesGroup`, `Http.openApiPath`, `Api.defaultPath`, `Ai.defaultMcpPath`, `Ai.defaultMcpProtocols` are
  six exported constants for six strings.
- The HTTP default `version` is `"0.1.0"` (`Http.ts:176`) and MCP's is `"0.0.0"` (`Ai.ts:185`) for the same Api.
- A watch is `GET …/watch?params=<JSON>`: JSON in a query string, URL-encoded by hand
  (`docs-site/guide/serve.md:40`). It is forced by `EventSource`; the guide should give a helper.

## Proposed shape

### Serving (findings 1, 2, 6, 7, 8)

One namespace, the surface in the name, Effect's `layer` prefix, and one call that mounts everything:

```ts
// before
Http.layer(LibraryApi)                       // HTTP endpoints
Api.layerHttp(LibraryApi)                    // RPC
Ai.toMcp(LibraryApi)                         // MCP
Http.toWebHandler(LibraryApi, store)         // fetch, HTTP only
Api.toWebHandler(LibraryApi, store)          // fetch, RPC only
type R = Api.Requirements<typeof LibraryApi>

// after
Api.layerHttp(LibraryApi)                    // the HTTP endpoints and /openapi.json
Api.layerRpc(LibraryApi)                     // the RPC group at /rpc
Api.layerMcp(LibraryApi)                     // the MCP endpoint at /mcp
Api.layer(LibraryApi)                        // all three; { http: false | …, rpc: …, mcp: … } turns one off
Api.toWebHandler(LibraryApi, store)          // one fetch for Api.layer
Api.openApi(LibraryApi)                      // the document
Api.toHttpApi(LibraryApi)  Api.toToolkit(LibraryApi)   // the Effect values, for those who leave
type R = Api.Services<typeof LibraryApi>
```

`Http` and `Ai` stay as deprecated re-exports for one minor, or go (0.x, DR-15 keeps no aliases). The
Cloudflare `serve` then becomes `Api.layer` plus the Worker adapter, and stops rebuilding handlers.

Request context, named for what it does and typed so the missing-`Actor` case has a readable error:

```ts
// before
Api.withRequestContext(LibraryApi, fromHeader)      // RequestContext<P, R> is a function
// after
Api.provide(LibraryApi, (request) => Effect.succeed(Context.make(Courier, …)))   // or keep the name
Api.withAuthentication(LibraryApi)                   // unchanged
// and Api.layer refuses an Api whose commands still need services, in words:
//   Api.layer: the commands ScanPackage read the Actor, which nothing provides.
//   Wrap the Api with Api.withAuthentication(api) or Api.withRequestContext(api, …).
```

The type-level version of that message is a branded string in the return type when `Services<A>` still holds
`Actor.Identifier` (the registry's `Checked<D>` already uses the trick, `RegistryDefine.ts:105`).

### One failure vocabulary (findings 3, 4, 5)

```ts
// before: in process
Commands.run(LoanBook, input)   // fails RequirementFailed | OptimisticLockError | SchemaError | …
// before: client
client.LoanBook(input)          // fails RequirementFailed | ConflictRetryExhausted | InvalidInput | …

// after: both
//   BookAlreadyLoaned | InvalidInput | ConflictRetryExhausted | StoreUnavailable (| Unauthenticated | …)
client.LoanBook(input).pipe(Effect.catchTag("BookAlreadyLoaned", …))
type F = Api.FailureOf<typeof LoanBook>      // a short name in hovers and errors
```

`InvalidInput` and `ConflictRetryExhausted` move to the core and `Commands.run` fails with them; the wire keeps
`RequirementFailed`'s fields but its `_tag` is the refusal's own name (with `requirement: "BookIsAvailable"`
beside it), which is what `target-api.md` §4 sketched. If the single tag must stay for the error catalogue, add
`Api.catchRefusal("BookAlreadyLoaned", …)` and rename `errorTypeName` to `refusal`.

### Atoms (finding 13)

```ts
// before
QueryAtom.make(OpenLoans, { book }, { source: "local", runtime })
QueryAtom.make(OpenLoans, { book }, { source: client })
CommandAtom.make(LoanBook, { source: "local", runtime })

// after: one object per place the atoms read and write; no string, no overloads
const local  = Atoms.local(runtime)            // or Atoms.fromRuntime(runtime)
const remote = Atoms.client(LibraryApi, client)
local.query(OpenLoans, { book })               // a family: the same params give the same atom
local.command(LoanBook)
remote.query(OpenLoans, { book })              // the query must be one the Api exposes: checked in the type
```

This is the shape of `AtomRpc` (`.query`, `.mutation`), removes the `source`/`sources` clash, gives each of the
two cases its own function (so the compiler's error is about that case), and makes the commit-token sharing
visible: it is per `Atoms` object, where today it is a hidden `WeakMap` keyed by runtime or client
(`Source.ts:52`).

### CLI and names (findings 10, 11, 12)

```sh
# before
GES_URL=… npx -p @causalog/api causalog run LoanBook --input '{"book":"…","member":"…","day":"2026-12-14"}'
# after
CAUSALOG_URL=… npx @causalog/api run LoanBook --book … --member … --day 2026-12-14
```

`npx @causalog/api` works when the package's single bin is named for the package or `bin` is a string; keep
`causalog` as a second bin name. Flags per input field come from `/openapi.json`, which `describe` already
reads; `--input '<json>'` stays for nested inputs. Header: `causalog-commit-token`.

## Ideas

| Id | Idea | Cost | Breaks API? | Confidence | Finding |
|---|---|---|---|---|---|
| AP-1 | One namespace with `layerHttp` / `layerRpc` / `layerMcp`; no Layer-returning `to…`; drop `Http` and `Ai` | M | yes | high | 1 |
| AP-2 | `Api.layer(api, options?)` and one `Api.toWebHandler` serving all three surfaces on any host | S | additive | high | 2 |
| AP-3 | `InvalidInput` and `ConflictRetryExhausted` in the core; `Commands.run` and the client fail alike | M | yes | high | 3 |
| AP-4 | A refusal catchable by its own name (its `_tag`, or `Api.catchRefusal`); `errorTypeName` renamed | M | yes (wire) | med | 4 |
| AP-5 | `Api.FailureOf<D>`, `Api.SuccessOf<D>`, `Api.InputOf<D>` by definition; stop inlining the model in hovers | S | additive | med | 5, 14 |
| AP-6 | `Api.Requirements` renamed `Api.Services`; today's `Services` made internal | S | yes | high | 6 |
| AP-7 | `procedures`, `watchers`, `handlers` off the public `Api` type; an `Api.tap`/middleware hook for hosts | M | yes | med | 7 |
| AP-8 | A readable refusal (type-level and at `layer`) when a command's `Actor` is unprovided | S | no | high | 2, 8 |
| AP-9 | Construction errors tagged, truthful for "same name, different definition", saying what to list where | S | no | high | 9 |
| AP-10 | `{ expose: … , debug: true }` or a `Config` flag that keeps error detail on the wire in development | S | additive | med | 9 |
| AP-11 | `CAUSALOG_URL`, `CAUSALOG_TOKEN`, `causalog-commit-token`; no `GES_*`, no `graph-*` | S | yes | high | 10 |
| AP-12 | The bin reachable as `npx @causalog/api`; or a bin shim in `causalog` that says where the CLI is | S | additive | high | 11 |
| AP-13 | CLI flags per input field from the OpenAPI document; `--input` kept | M | additive | med | 12 |
| AP-14 | Remove `.uses` from doc comments; `httpStatusOf` into the namespace; one default `version` | S | partly | high | 8, 14 |
| AP-15 | What `@causalog/api` and `@causalog/atom` take from `causalog/internal` gets a public home | M | additive | high | 13 |
| AT-1 | `Atoms.local(runtime)` / `Atoms.client(api, client)` with `.query` and `.command`; no `source` option | M | yes | med | 13 |
| AT-2 | Query atoms are families by default (same params, same atom) | S | no | med | 13 |
| AT-3 | `Client` typed by the `Api` (`Api.Client<typeof LibraryApi>`), so a query the Api does not expose is a type error | S | yes | high | 13 |
| AT-4 | `lastSyncedAt` removed until a store records it | S | yes | high | 13 |

## Where the shipped API diverges from `target-api.md`

| `target-api.md` §8, §4 | Shipped | Note |
|---|---|---|
| `import { Api } from "causalog"` | `import { Api } from "@causalog/api"` | by design (DR-12); the target's import line is stale |
| `Api.make(Company, { expose, access: policy })` | `Api.make(Company, { expose })` | `access` is 0.4 |
| `Api.http(CompanyApi)` | `Http.layer`, `Http.toWebHandler`, `Http.toHttpApi`, `Http.openApi` | another namespace |
| `Api.mcp(CompanyApi)` | `Ai.toMcp`, `Ai.mcpTools`, `Ai.toToolkit`, `Ai.toolkitHandlers` | another namespace |
| `Api.client(CompanyApi)` "over HTTP, WebSocket or in-process" | `Api.clientHttp`, `Api.clientInProcess` | no WebSocket |
| `Api.cli(CompanyApi)`: `company scan-package --assignment …` | bin `causalog run <Command> --input '<json>'` | generic, not generated |
| failures `Forbidden \| DeviceWasReturned \| ConflictRetryExhausted \| MissingCausalParent` | `RequirementFailed` (one tag) `\| InvalidInput \| ConflictRetryExhausted \| ChainExecutionError \| …` | finding 4 |
| "`OptimisticLockError` stays internal" | a root export of `causalog`; `Commands.run` fails with it | finding 3 |
| `Queries.watch` → `Stream<Timeline>` | shipped, and on every surface but MCP (`<name>.watch`, SSE) | ahead of the sketch's table |
| (not sketched) | `Api.withRequestContext`, `Api.withAuthentication` | new |
| (not sketched) | `@causalog/atom` | new |

## Not verified

- Finding 7's claim that the Worker's rebuilt handlers drop the watch procedures is from reading
  `Cloudflare.ts:196-204` against `Api.ts:207-220`; I did not run a watch over RPC on workerd.
- `npx causalog` failing (finding 11) is from the two `package.json` files; nothing is published, so not run.
- The runtime text of `InvalidInput.message` (it is `SchemaError.message`) was not captured.
- The atom proposal was not sketched in code; `AtomRpc`'s shape is from its type declarations only.
