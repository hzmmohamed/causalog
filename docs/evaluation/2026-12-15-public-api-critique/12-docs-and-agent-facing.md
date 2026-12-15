# Docs, examples and what an agent can read

Read at `bfffa9d5`. How a newcomer, human or coding agent, learns the API: the docs site (`docs-site/`), the
examples (`examples/`), the READMEs, the JSDoc that ships in `dist/*.d.ts`, the error messages, and the files
written for agents. The numbers were measured by a script over `api/*.api.md` and the sources (a heuristic: it
counts a JSDoc block before a declaration, and a fenced block, an indented code block or `@example` inside it; it
does not judge accuracy). The error messages were triggered for real on the memory store.

## What works

- **The tutorial's code is real.** The numbered guide (install → events → commands → queries → verify → serve →
  deploying) includes `examples/getting-started/src/*.ts` with VitePress `<<<` regions: 38 includes, each from a
  file that is type-checked and tested. `pnpm docs:examples` extracts the 8 inline blocks marked ` ```ts example`
  and type-checks them against the built packages (`scripts/docs-site.ts`). The template is generated from the
  same files (`11-create-causalog.md`).
- **JSDoc is nearly everywhere and it ships.** 916 of 1005 public units (exports and namespace members) have a
  JSDoc block (91%; the core 94%). `removeComments: false`; the core's `.d.ts` files carry 1225 blocks. The prose
  is specific: required versus optional, defaults, what a refusal looks like.
- **Module headers read as documentation**: `Command.ts`, `Requirement.ts`, `Query.ts`, `Model.ts` each open with
  a worked example and a sentence that reads the example aloud. 23 of 57 namespace headers have an example.
- **Run-time messages name the thing and often the fix** (table below).
- **There is an error catalogue** (`api/errors.md`, generated, 67 tags, on the site under `reference/`) and an API
  report per package with a budget.
- **The first code block of the root README and of `packages/causalog/README.md` compiles** against today's
  exports (checked with tsgo).

## What does not

### 1. Almost no export has an example where an agent will look

| | units | with JSDoc | with an example in the JSDoc |
|---|---:|---:|---:|
| all packages | 1005 | 916 (91%) | **16 (2%)** |
| `causalog` (three public entries) | 382 | 359 (94%) | **8 (2%)** |
| callable or value units only | 498 | 468 (94%) | 14 (3%) |
| `@causalog/sync` | 208 | 179 (86%) | 2 |
| `@causalog/testing` | 267 | 236 (88%) | 0 |

The examples that exist are in module headers, which an editor never shows on hover and which a `.d.ts` bundle
separates from the functions they describe. The members a model author calls have none: `Registry.define` is the
exception; `Model.kit`, `Model.make`, `Query.make`, `Filter.tag`, `Filter.or`, `Queries.run`, `Queries.watch`,
`Commands.run`, `Requirement.make`, `refuse`, `Rule.always`, `Rule.stable`, `Memory.layer`, `Postgres.layer`,
`Sqlite.layer`, `Api.make`, `Http.layer`, `Ai.toMcp`, `QueryAtom.make`, `CommandAtom.make`, `Verify.model`,
`Actor.provide`, `Actor.test`, `Authentication.bearer`: prose only.

Effect, the library's own substrate, does the opposite (`research-notes.md` A8): in `effect@4.2.1`'s sources,
`**Example**` headings with a fenced, test-run block appear 6618 times, with `@since` 16918 and `@category` 15157
times; causalog has 0 `@since`, 0 `@category`, and 31 `@example` tags, mostly in modules no entry point exports.
Effect's own advice on agents: "Coding agents rely on patterns and examples, not descriptions"
(`research-notes.md` S41).

### 2. The only file written for agents is stale, about unexported code, and injected into every session

`git ls-files` finds one agent-facing file in the repository: `packages/causalog/src/AGENTS.md`, titled "Graph
Event Store — Projector Implementation Guide" (139 lines). It documents `RelationalProjector` and
`FreeRelationalProjector`, which no entry point exports (not even `./internal`); an internal review already calls
it "partly stale" (`docs/architecture/module-map/01-definitions.md:627`). Agent harnesses load the nearest
`AGENTS.md` when a file is opened (the agents.md convention: "the closest file to the edited code takes
precedence", `research-notes.md` S54). So every agent that opens any file under `packages/causalog/src/` is
first told, under the old product name, how to checkpoint a projector that is not part of the API. It was
injected into the session that wrote this critique each time a file there was read.

There is no root `AGENTS.md`, no `CLAUDE.md`, no `llms.txt` from the docs build, and the template generates none.

### 3. The package an agent installs holds no documentation but the `.d.ts` comments

Every package's `files` is `dist`, `README.md`, `LICENSE` (the core adds `CHANGELOG.md`). The core's tarball is
1.1 MB packed, 4.3 MB unpacked, 60% of it source maps; it has no `src/`, no docs, no examples, no `AGENTS.md`.
`@causalog/api`'s README is 14 lines with no code; `@causalog/postgres` and `@causalog/sqlite` have no example;
`@causalog/sync`'s example is a fragment with undeclared names; `@causalog/alchemy` and `@causalog/testing` have
no install line. `effect@4.2.1` ships `AGENTS.md`, `CLAUDE.md`, `src/` and an `ai-docs/` folder of runnable
examples in its tarball (`research-notes.md` S2, S20), and Alchemy's README opens with a prompt for the user's
agent and links an `llms.txt` (S22).

### 4. The reference is a list of names

`pnpm docs:reference` writes 24 pages from the API reports: per entry point, a table of name, kind and source
file. No signature, no JSDoc, no example; nothing is generated from the comments that took the effort. A reader
who wants `Filter.tag`'s parameters is sent to GitHub, where the kit's signature is in `Query.ts` and the free
function's in `Filter.ts` (`03-filters-queries-reducers.md` finding 1).

### 5. The guide has gaps exactly where the API has traps

- **Changing an event** (`revisePayload`, `addBacklink`, `deprecate`, `agree`): not on the events page; a
  paragraph on the sync page (`01-registry.md` finding 3).
- **Handling a refusal**: no page shows `Effect.catchTag` or a match on `errorTypeName`; the only call site is a
  test's `toMatchObject` (`02-commands-requirements-chains.md` finding 1).
- **A command that appends two events** (`ctx.refs`): nowhere.
- **Which import comes from which entry point**, and "definitions from the kit, running from the root": nowhere.
- **Errors**: the catalogue is under Reference; no guide page says which errors a caller should handle and how.
- **`Story`** has no page (`10-testing.md` finding 10).
- **A glossary**: the vocabulary is decided in `docs/decisions/2026-12-domains-and-vocabulary.md` (40 terms) and
  is not on the site.

Four pages use hand-written fences that nothing checks (`events.md`, `commands.md`, two in `serve.md`, two
in `first-principles.md`), and the two newest and longest pages (`guide/sync.md`, 266 lines; `guide/identity.md`,
216 lines) have one and two checked blocks; [`05-store-packages.md`](05-store-packages.md) and [`06-sync.md`](06-sync.md) found a call in
the guide that does not exist (`Kv.streamStateBacking`) and a module-header example that does not compile.

### 6. Error messages: good at definition time, poor at the two calls users make most

Triggered for real (script in the scratch directory, memory store):

| Case | Message | Names the thing | Says why | Says what to do |
|---|---|---|---|---|
| backlink cycle | `Registry.define: backlink cycle A → B → A` | yes | yes | no |
| backlink to an undefined tag | `Registry.define: "A" backlinks "Nope", which no domain defines` | yes | yes | implied |
| field and backlink share a name | `…both named "r"; rename one (a command's input holds both)` | yes | yes | **yes** |
| unknown `oneFactPer` key | `"A"'s oneFactPer key names "y", which is neither a payload field nor a backlink` | yes | yes | implied |
| `requires` repeats one | `Command "Twice": requires lists Avail more than once` | yes | yes | implied |
| `Model.make`, duplicate | `ModelInvalid: Model "M" is invalid: command "BookAdded" is listed more than once.` (+ `problems`) | yes | yes | implied |
| `tracesTo` with a wrong `via` | `Filter on BookLoaned: the backlink path "no.such.path" does not lead anywhere ("no")` | yes | yes | no (does not list the paths that do) |
| template reads a parameter | `…a template places a parameter where an id goes … Write sources as a function of the parameters instead` | yes | yes | **yes** |
| `Commands.run`, a field missing | `SchemaError: Missing key at ["isbn"]` | field only | no | no |
| `Commands.run`, `"nope"` where an id goes | `SchemaError: Expected a string matching the RegExp ^b[a-z2-7]+$ at ["book"]` | field only | a regular expression | no |
| a requirement refuses | `RequirementFailed: This book is on loan.` | yes | yes | n/a |
| `Queries.run`, wrong parameter | `TypeError: ancestor is not iterable` + a stack into `dist/chunk-ZGQBOS4Q.js` | **no** | **no** | **no** |
| `oneFactPer: "content"`, no actor (cast) | *accepted* | | | |
| `Filter.tag("Nope")` (cast) | *accepted* | | | |

No message names the command or query for input errors, none links the catalogue or a guide page, and the
definition-time throws are plain `Error`s (only `ModelInvalid` is tagged and carries data). The compile-time side
is in the main document's cross-cutting section: the two most common mistakes print the whole registry literal.

### 7. The old name is still in things a user or an agent reads

"graph-eventstore" has 777 hits in tracked files; almost all are history (`docs/plans`, `docs/reviews`,
`packages/causalog/docs/history`), which `docs/README.md:3` explains. What leaks into the product:

| Where | What | Seen by |
|---|---|---|
| `packages/alchemy/src/Gate.ts:101`, `StoreSchema.ts:74` | Alchemy resource types `"GraphEventStore.Gate"`, `"GraphEventStore.StoreSchema"`, written into users' stack state | users (state files), agents |
| `packages/causalog/src/StoreErrors.ts:289`, `store.ts:147` | the exported type `GraphStoreError` | users of `causalog/store` |
| `README.md:3`, `packages/causalog/README.md:3` | first sentence: "…over a graph event store" | everyone, npm page |
| `packages/alchemy/README.md:15`, `examples/company/alchemy.run.ts`, `docs-site/guide/deploying.md:119` | `import * as Graph from "@causalog/alchemy"`, `Graph.gate`, `Graph.check` | users copying the example |
| `packages/causalog/src/AGENTS.md:1` | "Graph Event Store — Projector Implementation Guide" | every agent in `src/` |
| `packages/api` | env `GES_URL`, `GES_TOKEN`; header `graph-commit-token` (`07-surfaces.md` AP-11) | users of the CLI and the Worker |
| the repository's directory and the T3 project | `graph-eventstore` | contributors; DR-74 renamed the GitHub repository |

`packages/graph-eventstore` itself: not in `origin/main`. In the owner's main checkout it is a directory of
untracked build leftovers (`dist/`, `node_modules/`, `.tsbuildinfo`, dated before the rename), invisible to git
and to npm. It does not confuse the published surface. It can confuse a human or an agent working in that
checkout: a `grep` or an editor's symbol search finds a second `DraftEventChain` in
`packages/graph-eventstore/dist/`, and nothing says it is dead. Deleting the directory is a one-line clean-up
for the owner (this critique did not touch it).

### 8. Retired shapes survive in comments that ship

`Model.ts:13` and `Query.ts:7-12` show `queryKit(libraryRegistry)` (an internal function) and
`Filter.tag(["BookLoaned", "BookReturned"])`, where the decision register writes `Filter.tag("A", "B")`;
`RegistryDefine.ts:293` explains the result by what it no longer has ("it has no `.add` and no `.seal()`");
`DraftEventChain.ts:478` uses another application's tags; JSDoc throughout cites todo ids (`AE05`, `Q04`, `QL05`,
`MD01`, `R2B-10`, `T35`) that mean nothing outside this repository's plans and are in the `.d.ts` a user reads.

## Proposed shape

**An example on every callable public member, run as a test (DX-2).** Adopt Effect 4's JSDoc layout, which its
tooling and its users' agents already know:

```ts
/**
 * Answers a query once, as of the store's current position.
 *
 * **When to use**
 *
 * Use for a one-shot read. For answers as they change, use {@link watch}.
 *
 * **Example** (A book's open loans)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Queries } from "causalog"
 * import { Memory } from "causalog/memory"
 * import { library, LoansOfBook } from "./library.js"
 *
 * const program = Effect.gen(function* () {
 *   const { value } = yield* Queries.run(LoansOfBook, { book })
 *   return value
 * }).pipe(Effect.provide(Memory.layer(library)))
 * ```
 *
 * **Fails with** `InvalidInput` (a parameter does not decode), `PositionAhead` (with `after`),
 * `PersistedStorageError`.
 *
 * @see {@link watch}
 * @category running
 * @since 0.1.0
 */
```

`pnpm docs:examples` already extracts and type-checks fenced blocks from Markdown; extend it to JSDoc blocks in
`packages/*/src` (one shared `library.js` fixture, the guide's model). Budget: the roughly 120 callable members
of the namespaces listed in finding 1 first; a CI count that only goes up. Todo ids move out of JSDoc into the
commit that did the work.

**Files for agents, in three places (DX-1).**

- `packages/causalog/AGENTS.md`, listed in `files`, so it is at `node_modules/causalog/AGENTS.md`: what the
  library is in five lines; the entry points and what each is for; the kit rule; a 60-line complete model; how
  to run a command and a query in a test; the ten mistakes this critique measured, each with the right call; a
  pointer to `node_modules/effect/AGENTS.md` ("Effect 4, not 3"); the error catalogue's location.
- A root `AGENTS.md` for contributors (build, test, the API report, the decision register), and
  `packages/causalog/src/AGENTS.md` deleted or moved to `docs/history/` with the projector builders.
- The template's `AGENTS.md` (`11-create-causalog.md` CC-1), generated from the package's.

**`llms.txt` and Markdown pages from the docs build (DX-3).** VitePress already holds every page as Markdown.
Emit, per the llms.txt proposal (`research-notes.md` S52: an H1, a blockquote summary, H2 sections of links):

```md
# causalog

> Entity-less event sourcing on Effect 4: content-addressed events linked by typed backlinks, commands with
> requirements, queries as the one read concept, stores on memory, SQLite, Postgres and key-value, sync for phones.

## Guide
- [Install](https://hzmmohamed.github.io/causalog/guide/install.md): a first program on the memory store
- [Events](https://hzmmohamed.github.io/causalog/guide/events.md): Registry.define, backlinks, oneFactPer, changing an event
- …
## Reference
- [causalog](https://…/reference/causalog.md): every export with its signature and example
- [Errors](https://…/reference/errors.md): 67 tags: kind, retryable, HTTP status, what to do
## Optional
- [First principles](…), [Side by side with Alchemy](…), [Benchmarks](…)
```

plus `llms-full.txt` (the guide and reference concatenated) and each page served at its URL with `.md`
appended, which the proposal and Stripe's docs both do (S52, S59).

**A reference generated from the comments (DX-4).** Signature, JSDoc and example per export, from the `.d.ts`
bundle (`@microsoft/api-extractor`'s model or `typedoc --json`), replacing the name tables. The API report keeps
its job (the budget).

**The missing pages (DX-5).** "Changing an event"; "Handling refusals and errors" (the catalogue's `expected`
rows, grouped by what the caller does); "Imports" (one table: entry point → what it is for → the ten names you
will use); "Glossary" (the decided vocabulary, generated from the decision file); a `Story` page.

**Messages that say what to do, at the two hot calls (DX-6).**

```
// before
SchemaError: Expected a string matching the RegExp ^b[a-z2-7]+$ at ["book"]
// after
InvalidInput: LoanBook: "book" must be the id of a stored BookAdded; got "nope" (not an event id).
```

```
// before
TypeError: ancestor is not iterable
// after
InvalidInput: LoansOfBook: parameter "book" is missing; expected the id of a BookAdded.
```

```
// before
Filter on BookLoaned: the backlink path "no.such.path" does not lead anywhere ("no")
// after
Filter on BookLoaned: no backlink "no" (in the path "no.such.path"). Paths from BookLoaned: "book", "member".
```

**The old name, once (DX-7).** One pull request: the resource type strings and header (before any user has state:
`09-alchemy-and-deployment.md` AL-1), `GraphStoreError` → `StoreError`, the READMEs' first sentence, the `Graph`
alias in examples and docs, `GES_*`. A CI grep for `graph[-_ ]?event ?store` outside the history folders keeps it
out.

## Ideas

| Id | Idea | Cost | Breaks API? | Confidence | Finding |
|---|---|---|---|---|---|
| DX-1 | `AGENTS.md` shipped in `causalog` (and referenced from each package's README); root `AGENTS.md` for contributors; delete or archive `src/AGENTS.md` | S | no | high | 2, 3 |
| DX-2 | An example on every callable public member in Effect's JSDoc layout, extracted and type-checked by `docs:examples`; a CI floor on the count | L (S to start: the 25 members named in finding 1) | no | high | 1 |
| DX-3 | `llms.txt`, `llms-full.txt` and `.md` pages emitted by the docs build | S | no | high | 2 |
| DX-4 | The reference generated from JSDoc (signature + comment + example), not from the name tables | M | no | med | 4 |
| DX-5 | Guide pages: changing an event; refusals and errors; imports; glossary; `Story` | M | no | high | 5 |
| DX-6 | `InvalidInput` messages for `Commands.run`/`Queries.run` that name the command or query, the field and the expected tag; filter path errors that list the valid paths | S | no (message text) | high | 6 |
| DX-7 | One pass removing the old name from contracts, exports, READMEs and examples; a CI grep | S | yes (resource types, `GraphStoreError`, header, env) | high | 7 |
| DX-8 | All guide fences either `<<<` or `ts example`; a check that fails on an unchecked `ts` fence | S | no | high | 5 |
| DX-9 | JSDoc without todo ids or "what it no longer has"; module-header examples use public names (`Model.kit`) | S | no | high | 8 |
| DX-10 | READMEs: an install line and one compiling example each (`api`, `postgres`, `sqlite`, `sync`, `alchemy`, `testing`); checked by `docs:examples` | S | no | high | 3 |
| DX-11 | Ship source maps separately or drop them from the tarball (60% of 4.3 MB); spend the bytes on `AGENTS.md` and examples | S | no | low | 3 |
| DX-12 | The owner deletes the untracked `packages/graph-eventstore/` in the main checkout | S | no | high | 7 |
| DX-13 | A CI grep that fails on `EventIdBrand<` or `as EventIdBrand` in `docs-site/` and `examples/` (see `01-registry.md` finding 11) | S | no | high | 5 |

## Not verified

- JSDoc *accuracy* was not checked, only presence; examples written as inline backticks are not counted.
- Whether agent harnesses other than the one used here inject `src/AGENTS.md` the same way (the convention says
  the nearest file wins).
- DX-4's tooling against tsup's chunked `.d.ts` output (the hashed chunk files) was not tried.
- The docs site was not built (`vitepress build`); the mechanics were read from `scripts/docs-site.ts` and the
  two cheap steps were run.
