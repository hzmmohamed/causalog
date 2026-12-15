# causalog: a critique of the public API

**Status:** a critique and a list of ideas (2026-12-15). It changes no library code. Read against `origin/main` at
`bfffa9d5`: the package entry points and API reports (`api/*.api.md`), the sources behind every public export,
`examples/`, `docs-site/`, `docs/architecture/target-api.md`, `api-ergonomics.md`, `interface-redundancy.md`,
`module-analysis.md`, both earlier evaluations and `docs/decisions/`. Per-module detail, with every call site and
compiler message, is in [`2026-12-15-public-api-critique/`](2026-12-15-public-api-critique/).

**The bar.** The API must be clear to coding agents and to humans. An agent should guess the right call from
names, types and errors without reading source. A human should read a call site aloud and understand it.

**How it was checked.** Throwaway snippets were type-checked with tsgo 7.0.0-dev.20260707.2 against the built
packages (Effect 4.2.1) and run on the memory store; every compiler and run-time message quoted here is real
output. JSDoc coverage and old-name leaks were measured by script. Effect's conventions were verified in the
installed `effect@4.2.1` sources, not recalled ([`research-notes.md`](2026-12-15-public-api-critique/research-notes.md);
the `effect-docs` MCP tools were not available in this session, so the installed package and the web were used).
Nothing was run against Postgres, a real hub or a deployed Worker.

**What is not criticised.** The fixed directions (no static scopes; authorization at command time and synced
events never re-authorized; authorization, requirements and authentication separate; explicit filter combinators
with `Filter.tag("A", "B")` meaning any of; opaque positions; missing parent refused, rule 1′) and the decision
register (DR-…) are constraints. Where a decision has an API cost, the cost is stated and the decision left alone.

## 1. Summary

The model-writing API is good. `Registry.define`, `Command.make`, `Command.record`, `Requirement.make`,
`Query.make` and `Filter.tag(…).tracesTo(…)` read as sentences, required things are required in the type, and
the ergonomics batch (DR-65 to DR-73) removed most of what the earlier studies found: the core went from 709
exported declarations to 178, with an API report, a budget and an error catalogue. A model in
`examples/company/src/Company.ts` is 380 lines that a domain expert could follow.

The problems are at the edges of that core: what happens when a call fails, what a name means when it is imported
from somewhere else, what the read side calls what the write side declared, and everything outside the core
(sync, the surfaces, testing), which still has the shape of code that grew inside an application. And the library
is nearly invisible to an agent: 2% of exports carry an example, and the one file written for agents describes
code that is not exported.

### The ten most consequential problems

| # | Problem | Evidence | Ideas | Detail |
|---|---|---|---|---|
| 1 | **A refusal cannot be caught by the name its author gave it, and one command fails with different errors depending on how it is called.** `Commands.run` fails with the same five tags for every command; `refuse("BookAlreadyLoaned", …)` becomes a string field. From a client the same conflict and bad input have other names | `Effect.catchTag("BookAlreadyLoaned")` does not compile; `OptimisticLockError`/`SchemaError` in process, `ConflictRetryExhausted`/`InvalidInput` over RPC | CM-1, CM-2, AP-3, AP-4, ST-3 | [02](2026-12-15-public-api-critique/02-commands-requirements-chains.md), [07](2026-12-15-public-api-critique/07-surfaces.md) |
| 2 | **One name, two signatures, depending on the import.** The root's `Filter.tag(registry, …)` and `Requirement.make(registry, …)` are not the kit's; `Command` and `Query` are only in the kit and the compiler suggests `Commands`. The decided spelling `Filter.tag("A", "B")` does not compile | `Expected 2-3 arguments, but got 1`; `Did you mean 'Commands'?`; `'"BookReturned"' has no properties in common with type 'TagOptions<…>'` | FL-1, FL-2, CM-6 | [03](2026-12-15-public-api-critique/03-filters-queries-reducers.md), [02](2026-12-15-public-api-critique/02-commands-requirements-chains.md) |
| 3 | **The read side renames the write side.** A link is declared and written as `backlinks` and read as `parents`; followed with `via`; selected as `"parents.x"`. The registry is `events:` going into a model and `registry` coming out; its type is `DefinedRegistry` at the root and `SealedEventRegistry` in every signature | `Property 'backlinks' does not exist on type 'StoredEventSingle<…>'` with no hint | RG-1, RG-5, QR-5 | [01](2026-12-15-public-api-critique/01-registry.md) |
| 4 | **Sync's contract is exported by an entry called `internal`, and a device is assembled by hand.** The ports, every error the guide names and types in public signatures live only in `causalog/internal`; there is no `Sync.device`; a replication selection cannot be written with the kit's `Filter` | 31 imports of `causalog/internal` in `@causalog/sync`; `origin` passed three times in the guide's minimal device | SY-1, SY-3, SY-4 | [06](2026-12-15-public-api-critique/06-sync.md) |
| 5 | **Almost nothing is written where an agent reads.** 91% of exports have JSDoc, 2% have an example; no `llms.txt`; the tarball ships no docs; the only `AGENTS.md` is titled "Graph Event Store", documents unexported projector builders, and is injected into every agent session that opens `src/` | 16 of 1005 units with an example; Effect 4.2.1 has 6618 `**Example**` blocks and ships `AGENTS.md` and `ai-docs/` | DX-1, DX-2, DX-3, CC-1 | [12](2026-12-15-public-api-critique/12-docs-and-agent-facing.md), [11](2026-12-15-public-api-critique/11-create-causalog.md) |
| 6 | **Every type error prints the registry, and some print the bundler.** `DefinedRegistry<EventsOf<{…whole literal…}>>` leads each message; the sentence that helps is on line four; `DraftEventChain` appears as `import("…/dist/AliasTable-Bwtp7yO7").k<…>`; the actor is `Identifier` | measured on the four-event guide model; a three-line named-registry pattern already fixes the first | RG-6, RG-7, X-1, AU-1 | [01](2026-12-15-public-api-critique/01-registry.md), §4.6 |
| 7 | **Three surfaces, three naming schemes, and no one call serves an `Api`.** `Http.layer` is HTTP, `Api.layerHttp` is RPC, `Ai.toMcp` is a Layer named `to…`; only the Cloudflare `serve` mounts all three | an agent asked to "serve over HTTP" picks `Api.layerHttp` and gets RPC | AP-1, AP-2 | [07](2026-12-15-public-api-critique/07-surfaces.md) |
| 8 | **Input is checked unevenly.** `Commands.run` takes encoded input (typed ids are plain strings) and fails with a bare `SchemaError`; `Queries.run` takes decoded parameters and checks nothing; type-level registry checks are not repeated at run time | `TypeError: ancestor is not iterable`; `Expected a string matching the RegExp ^b[a-z2-7]+$` for a bad id; the reference example casts ids with `as never` to call `Queries.run` | QR-1, CM-3, DX-6, RG-7 | [03](2026-12-15-public-api-critique/03-filters-queries-reducers.md), [12](2026-12-15-public-api-critique/12-docs-and-agent-facing.md) |
| 9 | **The old name is frozen into contracts.** Alchemy resource types `GraphEventStore.Gate` and `GraphEventStore.StoreSchema` (written into users' stack state), the header `graph-commit-token`, `GES_URL`/`GES_TOKEN`, the exported `GraphStoreError`, the `Graph` import alias in every deploy example | grep; cheap today, a state migration after the first user deploys | AL-1, AP-11, DX-7 | [09](2026-12-15-public-api-critique/09-alchemy-and-deployment.md), [12](2026-12-15-public-api-critique/12-docs-and-agent-facing.md) |
| 10 | **Second ways and surface that does nothing.** `Requirement.make` still returns a builder without `over`; `sources` is a function or `{ template }`; evolution methods take other shapes than `define`; `Access.Policy` is a root export nothing enforces; `Deployment.manifest` is called by one test; `@causalog/alchemy/Testing` exports nothing; `@causalog/testing`'s root mixes Effects with calls that register vitest suites | each measured in its module file | CM-5, QR-2, RG-2, AU-7, DP-2, AL-4, TE-9 | [02](2026-12-15-public-api-critique/02-commands-requirements-chains.md), [08](2026-12-15-public-api-critique/08-auth.md), [10](2026-12-15-public-api-critique/10-testing.md) |

`packages/graph-eventstore` does not exist on `main`. In the owner's main checkout it is a directory of untracked
build leftovers from before the rename (`dist/`, `node_modules/`, `.tsbuildinfo`). It is invisible to git and npm
and does not affect the published surface; it does put a second, dead `DraftEventChain` in front of any search
run in that checkout. Deleting it is a one-line clean-up (DX-12). The name's real leaks are item 9.

## 2. Principles the API was judged against

Each is checkable, and each has a source. `S…` and `A…` refer to
[`research-notes.md`](2026-12-15-public-api-critique/research-notes.md), which holds the URLs, the file paths in
`effect@4.2.1` and the excerpts.

| # | Principle | How to check | Source |
|---|---|---|---|
| P1 | **One word per concept, the same on the write side and the read side.** | List every name a value has from declaration to read; there should be one | Bloch: "consistent", "least astonishment" (S55); Anthropic: "input parameters should be unambiguously named" (S53); the repository's own vocabulary decision (DR-I) |
| P2 | **One way to do a thing.** A second form needs a reason a reader can see at the call. | Count overloads and alternative option shapes per function | Anthropic: "overlapping tools can also distract agents" (S53); Bloch: "When in doubt, leave it out", "Overload with care" (S55); TypeScript handbook on overloads versus unions (S58); DR-68 ("no second way") |
| P3 | **A name has one signature wherever it is imported from.** | Import each name from each entry that has it; compare | Bloch, least astonishment (S55); Effect: `import { Effect } from "effect"` and `effect/Effect` are the same module (S42) |
| P4 | **Spell things as the host ecosystem does, in its current version.** `make` for values; `layer`, `layer<Variant>` for layers; `Context.Service` keys that include the package; `is…` guards; `…Unsafe` suffix; `to…` for conversions. Agents' priors are Effect 3; a third dialect is worse than either | Compare against `effect@4.2.1` sources | A2–A4 (194 `make`, 75 `layer`, key rule in Effect's shipped `AGENTS.md`); LLMs keep using deprecated APIs they were trained on (S57) |
| P5 | **Failures are typed, tagged, and catchable by the name the author gave.** Expected failures in the error channel, defects outside it; a wrapper error carries a tagged `reason` | `Effect.catchTag(<the name>)` compiles for each documented failure | Effect: two error types (S43), yieldable tagged errors (S46), `reason` unions in `SqlError`/`HttpClientError` (A6), `Schema.TaggedError` in its agent guide (S2) |
| P6 | **An error says what is wrong, where, and what to do next.** | Trigger it; grade the message on those three | Anthropic: "clearly communicate specific and actionable improvements, rather than opaque error codes" (S53); Alchemy's typed-error doctrine (S50) |
| P7 | **Refuse at definition time, and the same at type level and at run time.** | Bypass the types with a cast; the run-time check should still refuse | Bloch: "easy to use and hard to misuse", "Fail fast" (S55) |
| P8 | **Every callable has an example that is run as a test.** | Count JSDoc blocks with a fenced example; check they are compiled | Effect 4.2.1: 6618 `**Example**` blocks marked `import.meta.vitest` (A8); "Coding agents rely on patterns and examples, not descriptions" (S41); Bloch: "Document every exported API element" (S55) |
| P9 | **Docs ship with the package and exist as plain text.** `AGENTS.md` in the tarball; `llms.txt`; pages as Markdown | `npm pack --dry-run`; fetch `/llms.txt` | Effect ships `AGENTS.md`, `CLAUDE.md`, `ai-docs/` (S2, S20); llms.txt proposal (S52); agents.md convention, nearest file wins (S54); Stripe's `.md` pages (S59); Alchemy's README (S22) |
| P10 | **Types print short, and every type in a public signature can be imported from a public entry.** | Read the first line of the error for the five commonest mistakes; hover the main values | Measured here; Bloch: "APIs should be self-documenting" (S55) |
| P11 | **A definition is a value separate from what serves it; surfaces are derived.** | One definition, several interpreters | Effect HttpApi: "Api definitions should always be separate from the server implementation" (A12, S20); Rpc groups (A13); Alchemy resources (A16) |
| P12 | **Options objects over positional arguments and boolean flags; siblings take arguments in one order.** | Look for calls with three or more positionals, booleans that change the result type, sibling callbacks with swapped parameters | Bloch: "Use consistent parameter ordering" (S55); Effect: `Rpc.make(tag, options)`, `HttpApiEndpoint.get(name, path, options)` (A12, A13) |
| P13 | **The surface is small, and what is public does something.** | For each root export: who calls it, what breaks without it | Bloch: "Public APIs, like diamonds, are forever" (S55); Anthropic: "Too many tools…" (S53) |
| P14 | **Stability is stated per export.** | A tag or an entry-point rule a reader can see | Effect: `@since`, `@category`, `@stability stable \| experimental \| unstable` on every export (A8) |

On P11 the library is exemplary: a `Model` is a value, an `Api` is a value, and HTTP, RPC, MCP, the client, the
CLI, the atoms, `Verify` and the deploy gate are all read from them. That is the design's centre and it holds.

## 3. Module by module

Each row of an "ideas" table is tagged **cost** (S: under a day, M: one to two days, L: three or more), **breaks**
(whether a user's code or stored state changes) and **confidence**. Only the leading ideas are repeated here; the
module files have all of them (about 130) with their call sites.

### 3.1 The registry — [`01-registry.md`](2026-12-15-public-api-critique/01-registry.md)

**Reads well.** The literal: a domain, an event, its fields, `oneFactPer`. Plain fields, tags as checked strings,
refusals that name the thing ("`"A"` has a payload field and a backlink both named `"r"`; rename one").
`Registry.describe` as data, `fingerprint` over exactly it.

**Does not.**

```ts
backlinks: { book: "BookAdded", member: "MemberRegistered" },                      // declared  (events.ts:24)
chain.add("loan", { tag: "BookLoaned", payload: { day }, backlinks: { book, member } })  // written (commands.ts:68)
fold: (f) => f.list((loan) => ({ loan: loan.id, book: loan.parents.book })),        // read      (queries.ts:9)
```

Evolution speaks another dialect: `revisePayload(tag, { payload: S.Struct({…}) })` where `define` takes plain
fields; `addBacklink(tag, { key, target, required: false | true | "from-now", migrate })` where `define` writes
`{ key: target }` and `Registry.optional`; a late backlink is optional unless said, a declared one required unless
said. None of it is on the events page. `Registry.evolution(previous, next)` returns incompatibilities and takes
descriptions where `fingerprint` takes a registry.

Added after the first version, from the owner's reading: the guide and the reference example write an id's type
by hand, `EventIdBrand<"BookAdded">`, twelve times, seven of them casts. The generic takes any string, so
`EventIdBrand<"BookAded">` compiles, and the brand is not tied to event ids. The kit's `Id("BookAdded")` already
completes and checks the tag; the examples do not use it for types (finding 11).

**Proposed.**

```ts
// before                                                      // after
loan.parents.book                                              loan.backlinks.book
f.latest("PackageAssigned", "parents.courier")                 f.latest("PackageAssigned", "backlinks.courier")
library.revisePayload("BookAdded", { payload: S.Struct({…}), upcast })
                                                               library.revisePayload("BookAdded", { payload: {…}, upcast })
library.addBacklink("BookReturned", { key: "desk", target: "DeskOpened", required: "from-now" })
                                                               library.addBacklink("BookReturned", { desk: "DeskOpened" }, { requiredFrom: "now" })
Registry.evolution(previous, next)                             Registry.incompatibilities(previous, next)
```

| Id | Idea | Cost | Breaks | Confidence |
|---|---|---|---|---|
| RG-1 | One word for the edge on the read side (`event.backlinks`, `"backlinks.x"`) | M | yes | high |
| RG-2 | Evolution methods take `define`'s shapes | M | yes | high |
| RG-6 | `Registry.Named<typeof r>` and the named-registry pattern in the guide and template (errors print `Library`) | S | additive | high |
| RG-7 | Property-name messages for the silent type refusals; tagged `RegistryInvalid`; type checks repeated at run time | S | no | high |
| RG-3 | "Changing an event" on the events page | S | no | high |
| RG-5 | One public registry type name; `model.events` | S | yes (names) | high |
| RG-11 | Ids named by the kit (`const BookId = Id("BookAdded")`, `type BookId = typeof BookId.Type`), never `EventIdBrand<"…">` by hand; no id casts in the examples | S | no | high |
| RG-12, RG-13 | `EventIdBrand` out of the root, a registry-constrained `Registry.IdOf`, and a brand that is an event-id brand | S, M | yes (names, types) | med |

### 3.2 Commands, requirements, the draft chain — [`02-…`](2026-12-15-public-api-critique/02-commands-requirements-chains.md)

**Reads well.** One definition object that its own header reads aloud; `Command.record(tag, { offline })`;
`Requirement.make(name, { over, holds, otherwise: refuse(…) })`; `requires: (input) => [R.for({…})]` with
`{ answers }` in `handle`; `ids.loan` by the name given in the chain.

**Does not.** Problem 1 of the summary, measured:

```ts
Commands.run(LoanBook, input).pipe(Effect.catchTag("BookAlreadyLoaned", …))
// error TS2345: Argument of type '"BookAlreadyLoaned"' is not assignable to parameter of type
//   '"ChainExecutionError" | "OptimisticLockError" | "PersistedStorageError" | "RequirementFailed" | "SchemaError" | …'
```

Seven words for one refusal (`refuse`, `Refusal`, `Refuses`, `Refused`, `alsoRefusesWith`, `RequirementFailed`,
`RequirementViolation`, plus `errorTypeName`); `holds: (answer, params)` beside `fails: (params, answer)`; a
builder overload DR-68 did not reach; type helpers keyed by a command registry that has no constructor any more
(`InputOf<R, N>`); a two-event chain (`ctx.refs`) that no guide page or example shows; `DraftEventChain.create`,
the library's one `create`. DR-69's cost: a branching `requires` is caught only by a run.

**Proposed.**

```ts
// after: the definition is unchanged; the failure channel is the command's own
Commands.run(LoanBook, input)
//  Effect<…, Refused<"BookAlreadyLoaned"> | InvalidInput | Conflict | StoreUnavailable, EventStore | Actor>
  .pipe(Effect.catchTag("BookAlreadyLoaned", (refusal) => …))
```

| Id | Idea | Cost | Breaks | Confidence |
|---|---|---|---|---|
| CM-1 | A refusal is a tagged error named by `refuse`; `run` fails with the command's own | L | yes | high |
| CM-2 | `InvalidInput` and `Conflict` in the core, the same in process and over a client | M | yes | high |
| CM-6 | "Definitions from the kit, running from the root": `Rule` into the kit, no free `Filter`/`Requirement` values at the root | S | yes | high |
| CM-4 | One word list for refusals; `holds` and `detail` in one argument order | S | yes | high |
| CM-5 | Remove the requirement builder, or one `Requirement.custom(name, {…})` | M | yes | med |
| CH-1 | A guide section and compiled example for a two-event chain | S | no | high |

### 3.3 Filters, queries, reducers — [`03-…`](2026-12-15-public-api-critique/03-filters-queries-reducers.md)

**Reads well.** `Filter.tag("PackageScanned").tracesTo(pkg, { via: "assignment.package" })`, with `via` completed
and a wrong path refused in one short line; a query as `description`, `params`, `sources`, `fold`; reducers that
read as what they compute; `Queries.run` and `Queries.watch` one word apart.

**Does not.** Problem 2, and: a list means "any" for tags and ids and "all" for ancestors
(`.tracesTo([a, b], …)`); narrowing by payload is `.where` for equality and a raw JSON Logic option on
`Filter.tag` for everything else, a time window is an option too; `sources` has a function form and a
`{ template }` form with identical bodies, chosen by knowing the engine; `bound` is warned about and not
enforced; `Queries.run` validates nothing.

**Proposed.**

```ts
// before
Filter.tag(["BookLoaned", "BookReturned"]).tracesTo(book, { anyRole: "BookAdded" })
Filter.tag("ParcelWeighed", { payload: { ">": [{ var: "weight" }, 20] }, occurredAt: window })
sources: { template: (p) => Filter.tag("PackageAssigned").tracesTo(p.pkg, { via: "package" }) },
// after
Filter.tag("BookLoaned", "BookReturned").tracesTo(book, { anyRole: true })
Filter.tag("ParcelWeighed").where({ weight: { gt: 20 } }).within(window)
sources: (p) => Filter.tag("PackageAssigned").tracesTo(p.pkg, { via: "package" }),   // template detected
```

| Id | Idea | Cost | Breaks | Confidence |
|---|---|---|---|---|
| FL-1 | Only the kit's `Filter` and `Requirement` are importable values | S | yes | high |
| FL-2 | `Filter.tag("A", "B")` variadic as decided; options become methods | M | yes | high |
| QR-1 | `Queries.run`/`watch` decode parameters and fail with `InvalidInput`; `Id(tag).parse` | S | additive | high |
| QR-2 | One `sources` form; the template is detected | M | yes | med |
| FL-3 | `tracesToAll` / `tracesToAny` for several ancestors | S | yes | med |
| QR-3 | `bound` enforced, or renamed until it is | S | yes | med |

### 3.4 The store contract and memory — [`04-stores.md`](2026-12-15-public-api-critique/04-stores.md)

**Reads well.** `Memory.layer(registry)` and its three siblings; capabilities as services, so a missing one is a
compile error; `EventStore.for(registry)`; a generated error catalogue of 67 tags.

**Does not.** `store.query(filter)` returns an `Effect` of a `Stream` through four overloads; what a layer
provides is typed by aliases only `internal` exports (`Layer<DeviceStoreServices>`); the store errors mix three
base classes, two suffix habits and four spellings of "the event's id"; `OptimisticLockError` at the root carries
sequence numbers; service keys are bare (`"EventStore"`); `causalog/store` is 125 flat names for three audiences.

| Id | Idea | Cost | Breaks | Confidence |
|---|---|---|---|---|
| ST-1 | `query`/`subscribe` return a `Stream`; `queryEncoded` replaces the `decode: false` overloads | M | yes | high |
| ST-3 | One error rule (base, suffix, field names, a message that says what to do, `reason` on storage failures) | M | yes | high |
| ST-2 | Public `Store.Core/Sequenced/Hub/Device` aliases on every layer's return type | S | additive | high |
| ST-4 | Service keys `"causalog/<Name>"` | S | yes (run time) | high |
| ST-5 | `causalog/store` for users of a store; authoring helpers elsewhere | M | yes | med |

### 3.5 Store packages — [`05-store-packages.md`](2026-12-15-public-api-critique/05-store-packages.md)

**Reads well.** One constructor shape across Postgres, SQLite and key-value; the SQL client comes from the
caller's layer, as `@effect/sql-*` expects.

**Does not.** A boolean option (`trackPending`) changes which services the Postgres layer provides; `live`,
`migrate` and `backfill` are three booleans whose defaults depend on each other; the store's structure is called
schema, layout, migration and DDL, with three loose functions (`applyStoreSchema`, `readStoreSchema`,
`postgresStoreSchema`) beside the namespace; `Kv.layer(registry, { store })` names its option after the thing
being built, and there are two key-value ports with an adapter; `json-logic-effect` is an Effect package whose
error extends `Error`.

| Id | Idea | Cost | Breaks | Confidence |
|---|---|---|---|---|
| PG-4 | `Postgres.migrate` / `.layout` / `.describe`, one word, one shared options value | S | yes | high |
| PG-2 | `Postgres.layerDevice` instead of `trackPending: true` | S | yes | med |
| KV-1, KV-2 | The option is `backing`; one key-value port; fix the guide's `Kv.streamStateBacking` | S | yes (docs fix: no) | high |
| JL-2 | A `JsonLogic` namespace; tagged error | S | yes | high |

### 3.6 Sync — [`06-sync.md`](2026-12-15-public-api-critique/06-sync.md)

**Reads well.** `Sync.hub({ authenticate, admit, receive, backupSafe })` is close to the target; the wire schemas
are data; admission and the receive gate are separate, as decided.

**Does not.** Problem 4. The guide's minimal device, push only:

```ts
const device = Layer.mergeAll(PushScheduler.PushSchedulerLive(origin), SyncHub.layerRpc(client, { origin })).pipe(
	Layer.provideMerge(Kv.layer(registry, { store: ListenableKeyValueStore.memory() }))
)
return yield* SyncClient.drainPending({
	...SyncClient.defaultWorkerConfig,
	deadline: Number.POSITIVE_INFINITY,
	handshake: SyncProtocol.handshakeRequest(registry, origin),
}).pipe(Effect.provide(device))
```

One condition has up to three error names by layer (`Unauthenticated`, `SyncAuthDenied`, `ReplicationDenied`);
the hub's admission refusal is called `AuthorizationError`, the one word the design says sync never does; layers
are named `…Live`, `layerRpc` and `PushScheduler.PushSchedulerLive`; "scope", a retired word, is the device API's
main noun; `ReplicationStream.define` needs `makeLineageEventFilter` lists and its `@example` uses another
application's tags.

**Proposed.** `Sync.device(registry, { origin, hub, push, pull, state })`, the registry and `origin` given once;
the ports and errors in a named public entry re-exported by `@causalog/sync`; selections written with the kit's
filters.

| Id | Idea | Cost | Breaks | Confidence |
|---|---|---|---|---|
| SY-1 | Ports, errors and public-signature types out of `causalog/internal` | M | additive, then yes | high |
| SY-4 | `Sync.device(registry, {…})` | L | additive | med |
| SY-3 | Replication selections take the kit's `FilterExpr`; fix the two non-compiling examples now | M (S for docs) | yes (docs: no) | high |
| SY-2 | One error name per condition; rename `AuthorizationError` | M | yes | high |
| SY-6 | `layer…` everywhere, no `Live`, no stutter; one key scheme | S | yes | high |

### 3.7 Surfaces: RPC, HTTP, MCP, CLI, atoms — [`07-surfaces.md`](2026-12-15-public-api-critique/07-surfaces.md)

**Reads well.** `Api.make(Model, { expose: { commands, queries } })` by value, nothing exposed by default; one
definition gives OpenAPI, an RPC group, MCP tools and a typed client.

**Does not.** Problem 7:

```ts
Http.layer(LibraryApi)        // the HTTP endpoints
Api.layerHttp(LibraryApi)     // the RPC group, over HTTP
Ai.toMcp(LibraryApi)          // the MCP endpoint, a Layer
```

Composing them by hand produces an error naming only `Identifier`, with no hint that the actor is missing;
`Api.Requirements` uses the library's domain word for Effect's `R`; the `Api` value exposes `procedures`,
`watchers`, `handlers`; the bin is `causalog` but ships in `@causalog/api`; atoms take a `source` option beside a
query's `sources`.

**Proposed.** One namespace: `Api.layerHttp`, `Api.layerRpc`, `Api.layerMcp`, and `Api.layer(api)` /
`Api.toWebHandler(api)` serving all three on any host.

| Id | Idea | Cost | Breaks | Confidence |
|---|---|---|---|---|
| AP-1 | `layerHttp` / `layerRpc` / `layerMcp` in one namespace; no Layer-returning `to…` | M | yes | high |
| AP-2 | `Api.layer(api, options?)` and one `Api.toWebHandler` | S | additive | high |
| AP-3, AP-4 | One failure vocabulary; a refusal catchable by name (with CM-1, CM-2) | M | yes (wire) | high |
| AP-8 | A readable refusal when a command's actor is unprovided | S | no | high |
| AT-3 | `Client` typed by the `Api` | S | yes | high |
| AP-12 | The bin reachable as `npx @causalog/api`, or a shim in `causalog` | S | additive | high |

### 3.8 Actor, authentication, access, OIDC — [`08-auth.md`](2026-12-15-public-api-critique/08-auth.md)

**Reads well.** Three stages kept apart in the types; `Actor.provide(Actor.test())` in a test; no implicit
anonymous actor.

**Does not.** The actor's requirement prints as `Identifier`; `Actor.Service<A>()` lets two application types
share one slot; reading `actor.app` needs a narrowing the examples themselves get wrong; `bearer` is a credential
in `Authentication` and a provider in `Oidc`; `Oidc`'s typed claims are erased to `unknown`, so the guide casts;
**`Access` is a root namespace nothing enforces**.

| Id | Idea | Cost | Breaks | Confidence |
|---|---|---|---|---|
| AU-7 | Remove `Access` from the root until a policy is enforced, or say so in its header | S | yes | high |
| AU-1 | The actor appears in `R` under a name that says "actor" | S | no | high |
| AU-6 | `Provider<Claims>` carried through to `toActor`; no cast in the guide | M | yes | high |
| AU-2 | `class Courier extends Actor.Service<Courier>()("Courier", { app })` | M | yes | med |

### 3.9 Alchemy and deployment — [`09-…`](2026-12-15-public-api-critique/09-alchemy-and-deployment.md)

The brief for this critique speaks of Alchemy "in every module". It is not, by decision: DR-09 keeps Alchemy out of the
core, and `pnpm alchemy-imports` enforces it. Alchemy touches exactly one package, `@causalog/alchemy`, through
two resources (`Gate`, `StoreSchema`) and a Cloudflare entry. The boundary on the core's side is
`Deployment.manifest`. That boundary is the problem: nothing crosses it.

**Reads well.** `examples/company/alchemy.run.ts` is 30 lines: a gate, a schema, a Worker.

**Does not.** Problem 9; the pre-deploy gate exists only inside the Alchemy package and returns strings, so a
user who deploys any other way has no gate; `Deployment.manifest` is called by one test; the deploy package
needs the testing package as a peer; resources are `gate(model)` (lower case, no id) and `StoreSchema("events",
…)` in one file; `./Testing` exports nothing.

| Id | Idea | Cost | Breaks | Confidence |
|---|---|---|---|---|
| AL-1 | Resource types `Causalog.Gate`, `Causalog.StoreSchema`; header `causalog-commit-token`: before any user state exists | S | yes (state) | high |
| DP-1 | `Deployment.check` / `Deployment.gate` in the core, tagged findings, typed error | M | additive | high |
| AL-2, AL-3 | `Gate("id", { model })` as a PascalCase resource; no `Graph` alias | S | yes | high |
| AL-4 | Remove the empty `./Testing` entry | S | yes (nominal) | high |

### 3.10 Testing — [`10-testing.md`](2026-12-15-public-api-critique/10-testing.md)

**Reads well.** `Verify.model(Library, options)` in one test finds a merge that breaks a rule and prints the
commands that did it; rules read as statements (`Rule.always(name, { over, forEach, holds, underMerge })`).

**Does not.** `Verify` is one function with thirteen numbers of budget; the four separate checks of
`target-api.md` §7 do not exist under it; `Story` takes the model's types and uses its strings:

```ts
Story.make(Company)
  .when("AssignPackage", { pakage: 1, courier: 1 })      // compiles: input is `unknown`
  .then({ a: "PackageAssignd" })                         // compiles: tags are `string`
  .refused("NoSuchRefusal")                              // compiles: refusal names are `string`
```

`runConformance` takes six positional arguments, two typed by this repository's ticket ids; the root entry mixes
Effects with calls that register vitest suites; `BOOK`, `MARY`, `seedLibrary`, `testActor` are root exports.

| Id | Idea | Cost | Breaks | Confidence |
|---|---|---|---|---|
| TE-6 | `Story.when(command, input)` by value, typed input, `then` typed by `emits`, `refused` by `requires` | M | yes | high |
| TE-1 | `Verify.rules`, `underMerge`, `orderIndependent`, `stores`, `evolves` each on its own | M | additive | high |
| TE-2, TE-3 | Named budgets; one `seed`; the report ends with the line that replays it | S | yes | high |
| TE-9 | `@causalog/testing/store` for what registers suites; the root imports no vitest | M | yes | high |
| TE-8 | `Conformance.suite({…})`: one options object | S | yes | high |

### 3.11 create-causalog — [`11-create-causalog.md`](2026-12-15-public-api-critique/11-create-causalog.md)

**Reads well.** The template is the guide's code, generated from the tested example; CI installs the scaffold
from tarballs and runs it.

**Does not.** One template, the finished Postgres-flavoured library, with "replace its domain with yours" as the
whole onboarding; nothing in the scaffold is addressed to an agent.

| Id | Idea | Cost | Breaks | Confidence |
|---|---|---|---|---|
| CC-1 | Generate `AGENTS.md` in every scaffold | S | no | high |
| CC-2 | `--template memory \| sqlite \| postgres \| worker` | M | additive | med |
| CC-3 | An empty starting model with "add next" comments | S | additive | med |

### 3.12 Docs and agent-facing files — [`12-…`](2026-12-15-public-api-critique/12-docs-and-agent-facing.md)

Covered in §4.7 and §4.8.

### 3.13 Where the shipped API diverges from `target-api.md`

`target-api.md` already lists what the ergonomics batch built differently (its table at the top). Beyond that
table:

| Section | Sketch | Shipped |
|---|---|---|
| §2 | `Filter.tag("A", "B", "C")`, `.window({ from, to })`, `{ anyRole: true }` | an array; an `occurredAt` option; `{ anyRole: "Tag" }` |
| §3 | one `sources` form; no `bound` | function or `{ template }`; `bound`, unenforced |
| §4 | a tagged error class per refusal; "`ScanPackage` fails with `Forbidden \| DeviceWasReturned \| ConflictRetryExhausted \| MissingCausalParent`" | `refuse(name, message)`; every command fails with the same union; `ConflictRetryExhausted` only in `@causalog/api`, `OptimisticLockError` at the root |
| §4 | `{ ids, token }`; `Queries.run(…, { after: result.token })` | `{ ids, all, appended, position, reply }`; `{ after: result }` |
| §4 | `Commands.merge`, `Commands.of(registry, […])` | a list given to `Model.make` |
| §5 | `Memory.layer({ registry })`, `layerTest` per store, `drivers:` | `Memory.layer(registry, options?)`; no `layerTest`; no drivers |
| §6 | `Sync.device({ hub, select })`, `Sync.hub({…})` | `Sync.hub` exists; no `Sync.device`; six namespaces |
| §7 | `Verify.orderIndependent`, `converges`, `contract`, `evolves`; `stores:` in `Verify.model` | one `Verify.model`; the laws under `./laws` |
| §8 | `Api.http(api)`, `Api.mcp(api)`, `Api.client(api)`, `Api.cli(api)` from `causalog` | `Http.layer`, `Ai.toMcp`, `Api.clientHttp`/`clientInProcess`, a generic CLI, from `@causalog/api` |
| §9 | `Deploy.postgres`, `Deploy.singleNode`, `GraphEventStore("company", {…})` | `Graph.gate`, `Graph.StoreSchema`, `Cloudflare.serve` |

## 4. Cross-cutting

### 4.1 Naming

- **Singular defines, plural runs** (`Command.make` / `Commands.run`, `Query.make` / `Queries.run`) is a real
  rule nobody states, with the compiler pointing the wrong way ("Did you mean 'Commands'?"). State it on an
  "Imports" page and remove its exceptions (CM-6).
- **The same thing under several names**: `backlinks`/`parents`/`via`; `events`/`registry`;
  `DefinedRegistry`/`SealedEventRegistry`; `position`/`frontier`/`head`/`CommitToken`; schema/layout/migration/DDL
  for a store's structure; `refuse`/`Refusal`/`Refused`/`Refuses`/`RequirementFailed`; `Unauthenticated`/
  `SyncAuthDenied`/`ReplicationDenied`; `store`/`backing` for the key-value port.
- **One name for several things**: `describe` (data for a registry, Cypher for a query); `for` (bind a
  requirement, type a store); `Subject` (two root types, `08-auth.md`); `bearer` (credential, provider); "HTTP"
  (`Api.layerHttp` is RPC); `Requirements` (`Api.Requirements` is Effect's `R`); `source`/`sources` in atoms.
- **Retired words in live names**: "sealed" (`SealedEventRegistry`), "scope" (the sync device API), "ghost"
  (`GhostNode`), "graph" (item 9).
- **Stutter**: `Reducers.ReducerKeyUnresolved`, `PushScheduler.PushSchedulerLive`, `SyncServer.SyncServerLive`,
  `ReplicationStream…`.
- **Casing**: namespaces at the root, flat lower-case functions in `causalog/store` and `@causalog/alchemy`
  (`gate`, `check`, `failures`, `serve`, `postgres`), `SCREAMING` fixtures in testing (`BOOK`, `MARY`), a
  PascalCase subpath (`@causalog/alchemy/Cloudflare`) beside lower-case ones (`@causalog/sync/hub`).

Idea **X-2**: put the decided vocabulary on the docs site as a glossary and add the pairs above to it, each with
the one word chosen; a CI grep for the retired ones in `packages/*/src` exports (S, no break, high).

### 4.2 Constructors

The verbs in use: `define` (registry, replication stream), `make` (model, query, command, requirement, api, actor,
admission, atoms), `record`, `kit`, `create` (the draft chain only), `always`/`stable`/`sometimes`, `refuse`,
`layer`, `hub`, `memory` (a fold-cache layer), `transform`/`plan`/`apply` (rewrites), and bare calls (`Id(tag)`,
`gate(model)`, `StoreSchema(id, props)`).

Effect 4.2.1 uses `make` 194 times and `layer` 75 times at the top level of its modules (A3, A4). The library
mostly agrees. What to settle (idea **X-3**, S, breaks names, high): `make` for every value constructor
(`DraftEventChain.make`, `ReplicationStream.make`); `Registry.define` stays as the one deliberate exception (it
declares, it does not construct one of several); every function that returns a `Layer` is `layer` or
`layer<Variant>` (`FoldCache.layerMemory`, `Api.layerMcp`, no `…Live`, no `to…`); a resource is PascalCase with
an id, as Alchemy's are.

The `X.make(name, { … })` shape, name first then one object, is consistent across query, command, requirement,
rule and model, matches `Rpc.make(tag, options)` (A13), and is the best thing about the API for an agent: having
seen one, it can write the others. Keep it everywhere a definition is made, and bring `Story`, `runConformance`
and the evolution methods to it.

### 4.3 Errors

The catalogue lists 67 tags (59 of them exported classes, by the API reports); the rule behind them has to be
inferred.

| | Today | Effect 4.2.1 does |
|---|---|---|
| base class | of 59 exported error classes: `Schema.TaggedError` 48 (written `S.` in 30 and `Schema.` in 18), `Data.TaggedError` 9, `Error` 2 | both exist; its agent guide uses `Schema.TaggedError` (S2) |
| name | 20 end in `Error`, 39 do not | mostly `…Error`, with exceptions (`NotFound`, `Forbidden`) (A6) |
| wrapper errors | `PersistedStorageError { message?, cause? }`, `RequirementFailed { errorTypeName }` | a tagged `reason` union with `isRetryable`; `Effect.catchReason` (A6, S35) |
| fields | `id`/`eventId`/`targetId`; `tag`/`eventTag`/`expectedTag`; `backlink`/`backlinkKey` | — |
| message | 4 of 15 store errors have none; the best say what to do; the two hot calls do not | — |
| definition-time | plain `Error`, except `ModelInvalid` with `problems` | — |
| per surface | different names in process and over a client | one schema both sides |

Idea **X-4** (a one-page design note first, then ST-3, CM-1, CM-2, SY-2, AP-3; M for the note and the core, L
for all packages; breaks names and the wire; high):

1. Every error is a `Schema.TaggedError` with a namespaced identifier (`"causalog/MissingCausalParent"`), so it
   can cross any wire unchanged.
2. A name says what is wrong in the domain's words and takes no suffix (`MissingCausalParent`, `Conflict`,
   `InvalidInput`, `EventNotFound`); the choice matters less than having one.
3. Shared fields are spelled once: `event`, `tag`, `backlink`, `parent`, `command`, `query`, `at` (a field path).
4. Every error has a `message` with three parts: what, where, what to do next. Every tag's JSDoc links its
   catalogue row.
5. Refusals are tagged by the name the author gave (CM-1). Storage failures carry `reason` and `retryable`.
6. Things thrown while a model is being defined are one tagged error per module with `problems`, as
   `ModelInvalid` is.
7. A failure has one name whether the command ran in process, over RPC, over HTTP or through MCP.

### 4.4 Layers and services

- `X.layer(registry, options)` on every store is right and matches Effect. The rest should follow (X-3).
- **Keys**: `"EventStore"`, `"EventStoreReader"` and the sync services use bare or mixed keys. Effect's shipped
  guide asks for the package and path in the key because the string is the identity (A2). Use `"causalog/…"`
  (ST-4, SY-6).
- **What a layer provides** should be a type a user can import and an editor can expand (ST-2, PG-1); today it
  is `DeviceStoreServices` from `internal`.
- **Two ways to provide**: `Effect.provide(Memory.layer(…))` and `Actor.provide(actor)` (a function that wraps an
  effect). The second is shorter; it is also the one service an agent will try to provide with
  `Effect.provide(Actor.layer(…))`, which does not exist. Offer `Actor.layer(actor)` beside `Actor.provide`, or
  say in the error why not (`08-auth.md`).
- **Services as classes with a static `layer`** is Effect 4's pattern (A2, S34). `EventStore` follows the first
  half; the layer lives in the store packages, which is correct here (several implementations).
- **An option must not change the provided services** (`trackPending: true`, PG-2): a different result is a
  different constructor.

### 4.5 Pipes and method chains

The library has no dual (data-first and data-last) functions and its values are not `Pipeable`. It uses option
objects for definitions and short method chains for refinement (`Filter.tag(…).tracesTo(…).where(…)`,
`f.set(…).exclude(…)`, `registry.revisePayload(…)`, `chain.add(…)`). For this domain that is the right call:
a method is found by completion on the value, reads left to right, and is what an agent tries first. Effect's own
`HttpApi` and `RpcGroup` do the same (`.add`, `.prefix`, `.middleware`; A12, A13).

Two things to settle before 0.3 adds combinators that are not refinements (`Query.accelerate`, materialisation
policies, annotations), which `target-api.md` §3 already writes as `.pipe(Query.accelerate(…))`:

- **X-5** (S, additive, med): make `Query`, `Command`, `Requirement`, filters and `Model` `Pipeable` now, and
  state the rule: refinements of a value are methods; transformations that apply to several kinds of value, or
  come from another package, are dual functions used with `.pipe`.
- Do not add a data-last twin to what is already a method. One way (P2).

### 4.6 Types: inference depth and what an error looks like

- **The registry literal in every message** (RG-6). Measured on a four-event model; a named interface reduces
  `Definition<DefinedRegistry<EventsOf<{…12 lines…}>>, …>` to `Definition<Library, …>` with no loss of inference.
- **Bundler names in messages** (idea **X-1**, M, no break, med). The declaration bundle exports through hashed
  chunk files with one-letter aliases (`dist/store.d.ts`: `k as DraftEventChain`, from
  `AliasTable-Bwtp7yO7.d.ts`), so errors read `import("…/dist/AliasTable-Bwtp7yO7").k<…>` and `Tags$1<…>`, and
  "go to definition" lands in a chunk named after an unrelated module. Emit declarations per source file
  (`tsc --emitDeclarationOnly`, or tsup's `dts` without splitting) or roll them up with a tool that keeps names.
- **Three idioms for a type-level refusal**: a property whose name is the message (`Command.ts`,
  `RegistryDefine.ts`), `ChainTypeError<Msg> = { __error: Msg }` (`DraftEventChain.ts`), and a bare mismatch
  (`'"content"' is not assignable to '"content" & readonly "x"[]'`). Use the first everywhere (RG-7, CH-2), and
  aim it at the parameter the user wrote, so it is the first line, not the fourth (CH-3).
- **Positional type parameters**: `CommandDefinition<Reg, Input, Named, Reply, R, Name, Emits, Errors>` has
  eight; `Bound<I, EReg, F, M, A>` five. Nobody writes them, but they are what a hover shows. Helpers by value
  (`Commands.InputOf<typeof LoanBook>`, CM-7, AP-5) keep users from ever spelling them.
- **Depth**: `tracesTo`'s `via` enumerates backlink paths to depth 6 (`Filter.ts:64-88`); the cost is measured by
  `pnpm bench:types` and was acceptable in the ergonomics study at 600 events. No change proposed; RG-6 should be
  benchmarked there before it is recommended for large models.
- **Casts at call sites.** The library erases types internally (28 `as never` in the four kit modules), which
  does not reach users. Three places in the examples and guide do cast: the running reference passes ids to
  `Queries.run` with `as never` four times (`examples/company/src/Story.ts:206-210`, the missing
  string-to-id step of QR-1), the OIDC claims (AU-6), and `Verify`'s failure (TE-5).

### 4.7 JSDoc and docs coverage

Measured: 91% of 1005 public units have JSDoc; 2% have an example; 0 `@since`, 0 `@category`; the generated
reference is a table of names; the tutorial path is entirely real, included code; the sync and identity pages are
mostly prose with one or two checked blocks; four pages have unchecked fences. The guide is missing exactly the
pages where the API has traps: changing an event, handling a refusal, a two-event chain, which import comes from
where, a glossary.

Ideas: DX-2 (an example on every callable member in Effect's layout, type-checked by the existing
`docs:examples` step; L in total, S for the first 25), DX-4 (a reference generated from the comments), DX-5 (the
missing pages), DX-8 (no unchecked fences), DX-9 (no todo ids in shipped comments), **X-6** (S, no break, high:
`@since` and a stability word per export, and count namespace members in the API report, which today counts
`Sync` as one name and hides 208 members).

### 4.8 Agent-facing docs

An agent meets the library in three places: a project that uses it (the scaffold, `node_modules`), the docs
site, and this repository. Today:

| Place | What it finds | What Effect 4.2.1 gives in the same place |
|---|---|---|
| `node_modules/causalog/` | `dist/*.d.ts` with JSDoc (2% with examples), a README, no source | `AGENTS.md`, `CLAUDE.md`, `src/`, `ai-docs/` with runnable examples |
| a scaffolded project | nine example files, no instructions | — |
| the docs site | HTML; no `llms.txt`, no `.md` pages | (its `llms.txt` URLs return 404 today; its agent guide is `LLMS.md` in the repository, S31, S37) |
| this repository | `packages/causalog/src/AGENTS.md`, stale, about unexported code, under the old name | a root `AGENTS.md` |

Ideas: DX-1 (an `AGENTS.md` shipped in the package: entry points, the kit rule, a complete 60-line model, the
ten measured mistakes with the right call, "Effect 4, not 3: read `node_modules/effect/AGENTS.md`"), CC-1 (the
same in every scaffold), DX-3 (`llms.txt`, `llms-full.txt` and `.md` pages from the docs build), and deleting
or archiving the stale file. Each is under a day. Together they are the cheapest large gain in this document:
every other idea changes what an agent must guess; these change what it is told.

One caution from the research: a model's habits come from old versions (S57). causalog's own surface changed
shape several times this month (`.add` chains, the command builder, `group`, the rename). Until an agent-facing file says
"there is no `.add`, no `.seal()`, no `withInput`", agents trained on this repository's history will write them.
That list belongs in `AGENTS.md`, not in the JSDoc of `define` (where it is now, `RegistryDefine.ts:293`).

## 5. A proposed order of changes

Grouped so each group could become one or a few pull-request briefs. Order is by what freezes soonest and what
is cheapest per unit of confusion removed; 0.x allows breaking changes (DR-11), and each rename costs more after
each release. Docs-only items are grouped so they can land as one pull request each time.

| # | Group | Ideas | Cost | Breaks | Why here |
|---|---|---|---|---|---|
| 1 | **Names frozen into state and wire** | AL-1, AP-11, DX-7 (resource types, header, env, `GraphStoreError`, `Graph` alias) | S | yes | free until the first user deploys; a migration after |
| 2 | **Agent-facing files and docs fixes, no API change** (one docs PR) | DX-1, CC-1, DX-3, DX-8, DX-9, DX-10, RG-3, RG-6 (the pattern), RG-11, DX-13, ST-7, CH-1, the guide's two wrong calls (KV-2, SY-3 docs), AU-3 examples, DX-12 | S each, M together | no | the largest gain per day; independent of every decision below |
| 3 | **The error rule** | X-4 note; then CM-1, CM-2, AP-3, AP-4, ST-3, ST-6, SY-2, QR-1, DX-6, RG-7 | L | yes (names, wire) | problem 1 and 8; touches every package, so it should precede other renames in the same files |
| 4 | **One name, one signature** | FL-1, FL-2, CM-6, CM-7, RG-1, RG-5, RG-12, RG-13, QR-6, X-3, ST-4, SY-5, SY-6, AU-1, AP-1, AP-2, AP-6 | M–L | yes | problems 2, 3, 7; mechanical once decided; the decisions are small and can be taken in one owner session |
| 5 | **Sync's public contract** | SY-1, AP-15, ST-2, PG-1, SY-3, SY-11, then SY-4 (`Sync.device`), SY-7, SY-8 | L | additive first, then yes | problem 4; the additive half can land before the rename half |
| 6 | **Second ways removed** | CM-5, QR-2, RG-2, FL-3, QR-3, PG-2, PG-3, PG-4, KV-1, TE-8, TE-10 | M | yes | problem 10; each is local to one module |
| 7 | **What the root claims** | AU-7, DP-1, DP-2, DP-3, AL-4, RG-10, ST-5, TE-9, TE-11, TE-12 | M | yes | surface that does nothing leaves; the gate becomes usable without Alchemy |
| 8 | **Types** | X-1 (declaration bundle), CH-2, CH-3, AP-5, AP-8, X-5 | M | no | problem 6; no user code changes |
| 9 | **Testing and the template** | TE-6, TE-1, TE-2, TE-3, TE-13, TE-14, CC-2, CC-3 | L | yes (Story), additive (Verify, templates) | larger design work; nothing above depends on it |
| 10 | **Examples at scale and a generated reference** | DX-2 (beyond the first 25), DX-4, DX-5, X-2, X-6 | L | no | ongoing; best done after groups 3–6 so examples are written once |

Decisions the owner would need before groups 3 and 4 (each is a choice between two consistent options, not an
open design question): `backlinks` or `parents` on the read side (RG-1); error names with or without a suffix
(X-4); whether `Commands.run` takes decoded or encoded input (CM-3); `Api.layerRpc` and friends in one namespace
(AP-1); whether the requirement builder has a surviving use (CM-5).

## 6. Not verified

- Nothing was run against Postgres, SQLite, a hub with a device, or a deployed Worker; the sync and surfaces
  findings are from sources, type-checked snippets and the guide.
- JSDoc accuracy; only presence and examples were counted.
- Type cost of the proposals (RG-6, CM-1, X-1) on a large model; `pnpm bench:types` was not run.
- The Alchemy documentation sites did not load; Alchemy's conventions were read from the installed
  `alchemy@2.0.0-beta.88` and its repository's `AGENTS.md`.
- `effect.website`'s `llms.txt` URLs returned 404 on 2026-12-15; whether that is permanent is not known.
- Each module file ends with its own "Not verified" list.

## 7. Files

| File | Covers |
|---|---|
| [`01-registry.md`](2026-12-15-public-api-critique/01-registry.md) | `Registry`, revisions, backlinks, domains, `DefinedRegistry` |
| [`02-commands-requirements-chains.md`](2026-12-15-public-api-critique/02-commands-requirements-chains.md) | `Command`, `Commands`, `Requirement`, `DraftEventChain` |
| [`03-filters-queries-reducers.md`](2026-12-15-public-api-critique/03-filters-queries-reducers.md) | `Filter`, `Query`, `Queries`, folds and reducers |
| [`04-stores.md`](2026-12-15-public-api-critique/04-stores.md) | `EventStore`, `causalog/store`, `causalog/memory` |
| [`05-store-packages.md`](2026-12-15-public-api-critique/05-store-packages.md) | `@causalog/postgres`, `sqlite`, `kv`, `json-logic-effect` |
| [`06-sync.md`](2026-12-15-public-api-critique/06-sync.md) | `@causalog/sync` and the sync ports |
| [`07-surfaces.md`](2026-12-15-public-api-critique/07-surfaces.md) | `@causalog/api` (RPC, HTTP, MCP, CLI), `@causalog/atom` |
| [`08-auth.md`](2026-12-15-public-api-critique/08-auth.md) | `Actor`, `Authentication`, `Access`, `@causalog/auth-oidc` |
| [`09-alchemy-and-deployment.md`](2026-12-15-public-api-critique/09-alchemy-and-deployment.md) | `@causalog/alchemy`, `Deployment` |
| [`10-testing.md`](2026-12-15-public-api-critique/10-testing.md) | `@causalog/testing`: `Verify`, `Story`, conformance, laws |
| [`11-create-causalog.md`](2026-12-15-public-api-critique/11-create-causalog.md) | the template |
| [`12-docs-and-agent-facing.md`](2026-12-15-public-api-critique/12-docs-and-agent-facing.md) | docs site, JSDoc, READMEs, error messages, agent files, the old name |
| [`research-notes.md`](2026-12-15-public-api-critique/research-notes.md) | sources: Effect 4.2.1 conventions verified locally, neighbours, agent-friendly API design |
