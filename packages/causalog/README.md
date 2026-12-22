# causalog

Entity-less event sourcing over a log of linked events, built with
[Effect](https://effect.website). No aggregates and no stream per entity: one
append-only log of content-addressed events, each linked by typed
**backlinks** to the events it depends on, so the store is a DAG. Commands
check **requirements** (conditions on queries' answers) against the events
they read; queries fold the events their filters select.

Extracted from [RouteLab](https://github.com/transportforcairo/routelab-oss) — a transit-data
platform that has run production write and sync traffic on this engine since
2026 — and prepared here as a standalone package.

> **Status: beta, not yet published;** the first npm release is 0.1. See
> [Limits and status](#limits-and-status) before depending on it.

## Getting started

**[The guide](https://hzmmohamed.github.io/causalog/guide/)** goes from
`npm install` to a deployed Worker in seven pages: install, define events,
commands, queries, verify, serve, deploy. Every page's code is a file in
[`examples/getting-started`](https://github.com/hzmmohamed/causalog/tree/main/examples/getting-started) that CI
type-checks and runs, one test per page, so the guide cannot drift from the
library.

```sh
npm install causalog effect
```

**Coding agents:** the package ships [`AGENTS.md`](./AGENTS.md) (`node_modules/causalog/AGENTS.md` once
installed): the entry points, the rules of the API, a complete model, and the mistakes it prevents. Read it
before writing code against causalog. The docs site is also at
[`llms.txt`](https://hzmmohamed.github.io/causalog/llms.txt), with every page as Markdown.

In short: events are declared once, grouped by domain; a command checks a
requirement and appends; a query answers from the DAG.

```ts
import { Schema as S } from "effect"
import { Model, Registry } from "causalog"

const library = Registry.define({
	Catalog: {
		BookAdded: { payload: { title: S.String, isbn: S.String }, oneFactPer: ["isbn"] },
		MemberRegistered: { payload: { name: S.String }, oneFactPer: ["name"] },
	},
	Lending: {
		BookLoaned: {
			payload: { day: S.String },
			backlinks: { book: "BookAdded", member: "MemberRegistered" },
			oneFactPer: ["book", "member", "day"],
		},
	},
})

const { Command, Requirement, Query, Filter, Id, refuse } = Model.kit(library)

const LoansOfBook = Query.make("LoansOfBook", {
	description: "A book's loans.",
	params: { book: Id("BookAdded") },
	sources: ({ book }) => Filter.tag("BookLoaned").tracesTo(book, { via: "book" }),
	fold: (f) => f.list((loan) => loan.id),
	bound: { events: 1_000 },
})

const BookIsNew = Requirement.make("BookIsNew", {
	over: LoansOfBook,
	holds: (loans) => loans.length === 0,
	otherwise: refuse("BookLoanedBefore", "This book was lent before."),
})

const LoanBook = Command.make("LoanBook", {
	description: "Lends a book that was never lent.",
	offline: false,
	input: { book: Id.existing("BookAdded"), member: Id.existing("MemberRegistered"), day: S.String },
	requires: (input) => [BookIsNew.for({ book: input.book })],
	emits: ["BookLoaned"],
	handle: (input, chain) =>
		chain.add("loan", {
			tag: "BookLoaned",
			payload: { day: input.day },
			backlinks: { book: input.book, member: input.member },
		}),
})
```

`Commands.run(LoanBook, { book, member, day })` runs it on any store (the
memory store in a test: `Memory.layer(library)` from
`causalog/memory`); `Model.make` gathers the events, commands,
queries and rules, which `Verify.model` (`@causalog/testing`) checks
and `Api.make` (`@causalog/api`) serves over HTTP, RPC and MCP. The
guide builds the whole thing, with returns.

More on [the docs site](https://hzmmohamed.github.io/causalog/): why
there are no aggregates ([event sourcing from first principles](https://hzmmohamed.github.io/causalog/first-principles)),
the [in-browser demo](https://hzmmohamed.github.io/causalog/demo), and
[the reference](https://hzmmohamed.github.io/causalog/reference/), generated from the API reports.

## Domains

Each tag's domain is the block of `Registry.define` it is written in; it is
documentation, never read at run time. `DomainMap.domainMap(registry, { commands })`
derives each domain's tags, the links between domains and any cycles, and
renders them (`toMermaid`, `toDot`, `toMarkdown`); `DomainLint.checkDomainMap`
compares the map with a checked-in baseline, so a new cross-domain link fails
with the exact line to add. The library example's map, as `toMermaid` renders it:

```mermaid
flowchart LR
  d0["Catalog"]
  d1["Lending"]
  d1 -->|2| d0
```

To split a large registry one file per domain, see
[One file per domain](./docs/guides/registry-by-domain.md).

## Packages and stores

| Package | What |
| --- | --- |
| `causalog` | the model (`Registry`, `Command`, `Query`, `Requirement`, `Rule`, `Model`, `Commands`, `Queries`); `./memory` the memory store; `./store` the store contract |
| `@causalog/sqlite` | the SQLite store: a single process, or an app that keeps a file on disk |
| `@causalog/postgres` | the Postgres store: a server backing many clients, `LISTEN`/`NOTIFY` push, filters compiled to SQL |
| `@causalog/testing` | `Verify.model`, the store laws and conformance suites |
| `@causalog/api` | `Api.make`: HTTP with OpenAPI, RPC and MCP from a model |
| `@causalog/alchemy` | deploying with Alchemy: the pre-deploy gate, the store's schema, a Cloudflare Worker |

Swapping stores is a layer swap; the registry, commands and queries are
store-agnostic. The key-value store is removed until 0.2, which rebuilds it
on the 0.1 store contract.

Every store layer takes the retention options (`RetentionOptions`,
`causalog/store`): `localOnlyTags`, tags whose events are kept and never sent,
and `negatingTags`, tags whose events negate another (a revocation, a return).
`Prunable.deleteEvents` refuses to delete a negating event while an event it
backlinks stays (`NEGATES_HELD`), so pruning never turns a refused check into
an allowed one; deleting both together goes ahead. A tag the registry lacks is
a defect at layer build. Until relations are declared (0.4) the store is told
which tags negate.

> **Note:** the Postgres store's live subscription uses PostgreSQL
> `LISTEN`/`NOTIFY`. If you put PgBouncer in front of it, use session mode
> (or skip PgBouncer) for the event-store connection — transaction mode
> returns connections to the pool between transactions and silently drops
> the `LISTEN` registration.

## Limits and status

- **Beta, not yet released.** This code has run production write and
  sync traffic inside RouteLab since 2026, but it has not shipped a single
  npm release and has no independent semver history. Its tests run in this
  repository (`pnpm test`; the Postgres suites need `GES_PG_URL`).
- **`json-logic-effect`** (the predicate engine `LineageEventFilter` and
  the SQL stores' compilers use) is a sibling package of this repository,
  published alongside the core.
- **`effect-wide-event`'s licence should be reconfirmed** before a real
  release — its npm listing shows no licence field, though its README states
  MIT. Only the unpublished projector code depends on it; no published entry
  point loads it.
- **Peer dependency on `effect`** is `^4.2.1`, the tested floor; it
  widens only when CI tests a newer minor. Effect 4 is a recent major and
  its own API still moves.
- **Not exported at all in 0.1:** the projector builders (relational,
  in-memory and declarative), projector leases and setup, and
  `DisplayAlias` (DR-15). They stay in the source
  tree, compiled and tested, but no entry point exports them: the root
  (`causalog`) exports what a model is written and run with,
  `./store` what a user of a store needs (readers, writers, positions,
  capabilities, what a store's layer provides, the draft event chain,
  filters as data, export and import, store errors) for code that appends
  or reads directly, `./store/authoring` the store author's kit (the store
  implementation kit, hashing, the reference matcher, the alias table,
  pending chains, the ancestor walk) for store and sync packages,
  `./memory` the memory store, and `./sync-ports` the ports a
  store implements for sync and their errors; the sync protocol, client and
  hub are `@causalog/sync`, and
  `@causalog/sqlite` and `@causalog/postgres` are the SQL
  stores. The `./internal` entry is the store packages' kit, not public API.
  Sync is rebuilt in 0.2, projections in 0.3.
- **Package names:** the unscoped `causalog` and
  `causalog-*` names of `docs/architecture/release.md` §4; the
  first npm release is 0.1.

## Credits

Built by the [RouteLab](https://github.com/transportforcairo/routelab-oss) / Transport for Cairo
team.

### Origins: Ralf Westphal's articles

The central ideas of this library come from Ralf Westphal's writing, where the
RouteLab team first encountered them: event sourcing without aggregates or
entities, one event stream, per-command consistency, and events scoped by the
events they reference. The library is an implementation of those ideas (with
its own additions: content-addressed ids, typed backlinks, a transitive lineage
index). Read these first:

- [True Agility Requires Event Sourcing](https://ralfwestphal.substack.com/p/true-agility-requires-event-sourcing): why aggregates and a single model block incremental development, and why events don't.
- [Command Context Consistency](https://ralfwestphal.substack.com/p/command-context-consistency): each command defines the slice of history it must be consistent with, instead of an aggregate boundary. This is the model behind the command registry and its requirements.
- [Slice me nice](https://ralfwestphal.substack.com/p/slice-me-nice): features as command and query slices that share only the event stream.
- [Scoping Events](https://ralfwestphal.substack.com/p/scoping-events): hierarchical chains of events instead of domain models. Events reference the events that scope them, which became this library's backlinks and its event DAG.

[`docs/concepts/01-event-sourcing-distilled.md`](./docs/concepts/01-event-sourcing-distilled.md)
is a distillation of the four articles with notes on where this library differs.

## License

MIT — see [LICENSE](./LICENSE).
