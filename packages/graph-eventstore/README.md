# graph-eventstore

Entity-less event sourcing over a graph event store, built with
[Effect-TS](https://effect.website). No aggregates, no streams-per-entity: a
single append-only log of content-addressed events, related to each other by
typed backlinks instead of being partitioned into per-entity streams.

Extracted from [RouteLab](https://github.com/transportforcairo/routelab-oss) — a transit-data
platform that has run production write and sync traffic on this engine since
2026 — and prepared here as a standalone package.

> **Status: beta, not yet published.** This README documents the package as
> it exists in RouteLab's monorepo today. See [Status](#status) before
> depending on it.

## Why not aggregates?

Traditional event sourcing partitions events into one stream per aggregate
(entity), because stream-based stores version-check a stream before
appending to it, and because a decade of DDD tutorials said that's where
consistency boundaries live. In practice this means every project starts
with a round of "what are our aggregates?" design sessions, and those
boundaries — once events are written against them — are expensive to change.

This library drops the partition. Every event lives in **one** stream.
Relationships between events are **backlinks**: a typed reference from a new
event to the event(s) that caused or scoped it. An entity's identity is
simply the id of the event that created it — there is no separate aggregate
id to invent and keep in sync.

```
Global event stream:
  BookAdded          { title: "Seeing Like a State" }
  MemberRegistered   { name: "Mary" }
  BookLoaned         { } ← backlinks: { book: BookAdded#1, member: MemberRegistered#1 }
  BookReturned       { } ← backlinks: { loan: BookLoaned#1 }
```

Backlinks compose into a DAG (directed acyclic graph) that gives you, for
free:

- **Causal history** — which events caused or enabled which other events.
- **Lineage queries** — "every `BookLoaned` that traces back to this book"
  (`Filter.tag("BookLoaned").tracesTo(book, { via: "book" })`), without a join table.
- **Lifecycle enforcement** — a `BookReturned` can only reference a real
  `BookLoaned`; the DAG itself guarantees the parent exists.

Business rules that are _not_ about event relationships — uniqueness,
cardinality limits, "this book has no open loan" — are enforced separately,
as **requirements**: declarative, payload-based checks a command runs before
it emits. This split (DAG enforces relationships, requirements enforce payload
rules) is the library's one opinionated idea; everything else follows from
it.

## 5-minute example

A small library-loans domain. Full runnable version in
[`examples/library-loans.ts`](./examples/library-loans.ts), with its registry
(one block per domain file) and commands under [`examples/library/`](./examples/library/)
— run it with:

```sh
pnpm install
pnpm exec tsx examples/library-loans.ts
```

**1. Define events and their backlinks** with `Registry.define`, one literal
grouped by domain:

```ts
import { Registry } from "graph-eventstore"
import { Schema as S } from "effect"

const registry = Registry.define({
	Catalog: {
		BookAdded: { payload: { title: S.String, isbn: S.String }, oneFactPer: ["isbn"] },
		MemberRegistered: { payload: { name: S.String }, oneFactPer: ["name"] },
	},
	Lending: {
		BookLoaned: {
			payload: {},
			backlinks: { book: "BookAdded", member: "MemberRegistered" },
			oneFactPer: ["book", "member"],
		},
	},
})
```

Per event, `payload` (plain fields, `{}` for none) and `oneFactPer` are
required: what makes two recordings one fact — payload fields and backlinks
(a natural key), `"occurrence"` (each recording is its own event), or
`"content"` for an event with an `actor` backlink. `backlinks` (default:
none), `actor` and `description` are optional. A backlink can be a single
tag, an array of tags (a union — "this event's parent is either an `A` or a
`B`"), or `Registry.optional(...)`. The type checks every backlink, key and
actor against the literal; a backlink cycle is refused when `define` runs.
The result also carries **evolution** (`.revisePayload()`, `.addBacklink()`,
`.deprecate()`), so changing an event never means editing its old definition
in place.

**2. Append a sequence of related events** with `DraftEventChain`, naming
nodes so later ones can reference them without juggling ids by hand:

```ts
import { DraftEventChain } from "graph-eventstore/store"
import { EventStore } from "graph-eventstore"
import { Memory } from "graph-eventstore/memory"
import { Effect } from "effect"

const seed = DraftEventChain.create(registry)
	.add("book", {
		tag: "BookAdded",
		payload: { title: "Seeing Like a State", isbn: "978-0300078152" },
		backlinks: {},
	})
	.add("mary", {
		tag: "MemberRegistered",
		payload: { name: "Mary" },
		backlinks: {},
	})

const program = Effect.gen(function* () {
	const store = yield* EventStore
	const { ids } = yield* store.append(seed)
	// ids.book, ids.mary — typed EventIdBrands, by the names given in the chain
})

Effect.runPromise(program.pipe(Effect.provide(Memory.layer(registry))))
```

`DraftEventChain` is the composable builder for multi-event appends:
`add(name, event)` adds a named node, `add(event)` an anonymous one. Nodes
can reference earlier named nodes (`ctx.refs`), declare input slots a caller
must fill (`ctx.input`), or take an id directly. Chains `compose()` into each
other and `concat([a, b])` together (`concat(chains, { names: "indexed" })`
for a batch built at runtime, each chain's names becoming `"<index>:<name>"`),
and the whole thing type-checks — `store.append` only accepts a chain with no
unfilled slots.

**3. Query by lineage** instead of joining tables:

```ts
import { Filter } from "graph-eventstore"
import { Stream } from "effect"

const filter = Filter.tag(registry, "BookLoaned").tracesTo(ids.book, { via: "book" })

const loans = yield * store.query(filter).pipe(Effect.flatMap(Stream.runCollect))
```

This returns every `BookLoaned` event whose backlinks trace back (directly
or transitively) to that one `BookAdded` event — no `loans` table, no
`book_id` foreign key, just a walk over the DAG. `via` is the backlink path
from `BookLoaned` to the book, typed by the registry: a path that does not lead
there does not compile. A filter also narrows by payload (`.where({ field:
value })`, or a JSON Logic predicate as `Filter.tag`'s `payload` option),
compiled to SQL where the backing store supports it.

### Filters

A read, a count, a subscription and each entry of a command's context take one
**filter expression**: a leaf (`Filter.tag`) or an explicit combination of
expressions. There is no implicit meaning for a list of filters. A leaf reads as
a sentence: the tag, then what narrows it.

```ts
import { Filter } from "graph-eventstore"

// Any of the parts, each evaluated on its own.
const activity = Filter.or(
	Filter.tag(registry, "BookLoaned").tracesTo(book, { via: "book" }),
	Filter.tag(registry, "BookReturned").where({ condition: "damaged" })
)

// Every part at once.
const longLoansOfBook = Filter.and(
	Filter.tag(registry, "BookLoaned").tracesTo(book, { via: "book" }),
	Filter.tag(registry, "BookLoaned", { payload: { ">": [{ var: "days" }, 14] } })
)

// Several tags with the same narrowing: exactly an `or` of one leaf per tag.
const history = Filter.tag(registry, ["BookLoaned", "BookReturned"]).tracesTo(book, {
	anyRole: "BookAdded",
})

// Exactly these events of the tag, by id.
const theseLoans = Filter.tag(registry, "BookLoaned").only(loan1, loan2)
```

(In a model, `Model.kit(registry).Filter.tag("BookLoaned")` takes no registry.)

- **Each leaf on its own.** A leaf matches on its own tag, `occurredAt` window,
  `ids` (`.only`), payload predicate (`.where`, or the `payload` option) and
  lineage (`.tracesTo`; the leaf's data field is `lineage`). Lineage is never
  pooled across leaves: `Filter.or(leaf tracing to n1, leaf tracing to n2)`
  reads both lineages' events. Within one leaf, several ids
  (`.tracesTo([a, b], { via })`) mean "all of them", and `.tracesTo` calls
  compose.
- **Role paths (DR-06).** `.tracesTo(a, { via: "courier" })` matches events
  that reach `a` through the `courier` backlink (dot-separate the keys for a
  longer path, `"shift.courier"`). The ancestor's tag is the id's own, and
  `via` is typed as the paths that lead from the leaf's tag to it, so a
  misspelt path does not compile. `.tracesTo(a, { anyRole: "Account" })` is
  path-free: `a` through any backlink path. A path that ends at a union
  backlink names the ancestor under each of its members.
- **No `not`.** Absence is an answer (`count` is 0), not a filter.
- **A predicate that throws fails the read**; it is never taken as "no match".
- `filterMatcher(expr)` is the reference semantics every store follows.

## Domains

Each tag's domain is the block of `Registry.define` it is written in
(`Lending: { BookLoaned: { … } }`); it is documentation, never read at run time. `DomainMap.domainMap(registry, { commands })`
derives each domain's tags, the foreign tags it links (imports) and its tags linked from
outside (surface), the edges between domains with the backlinks behind them, any cycles
(with the links to move to break each) and the domains each command emits into; it
renders as Mermaid (`toMermaid`), Graphviz (`toDot`) or Markdown (`toMarkdown`).
`DomainLint.checkDomainMap(map, baseline, rules)` compares the map with a checked-in
baseline file (`DomainLint.baselineOf(map)`), so a new cross-domain link, a stale entry
or a new cycle fails with the exact line to add or remove, and optional rules such as
`{ deny: ["Lending", "Catalog"] }` hold regardless; `DomainLint.expectDomainMap(registry,
{ baselinePath })` does it from a test and rewrites the file when
`GES_UPDATE_DOMAIN_BASELINE=1`. The library example's map, as `toMermaid` renders it:

```mermaid
flowchart LR
  d0["Catalog"]
  d1["Lending"]
  d1 -->|2| d0
```

To split a large registry and its command files one file per domain with
today's API (a domain's block per file, defined together; seam events in the
linking domain's file; one model listing every command), see the guide
[One file per domain](./docs/guides/registry-by-domain.md).

## The three stores

One `EventStore` service, three
interchangeable backends. The memory store is a subpath of this package; the
SQLite and Postgres stores are packages of their own, each with its driver as
a peer dependency, so you only pull in the driver you need:

| Store        | Import                      | Use it for                                                                                                                           |
| ------------ | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| **Memory**   | `graph-eventstore/memory`   | Tests, examples, anything that doesn't need to survive a process restart.                                                            |
| **SQLite**   | `graph-eventstore-sqlite`   | A single-process server or an embedded/offline-capable app that wants a real file on disk without running Postgres.                  |
| **Postgres** | `graph-eventstore-postgres` | Production: a server backing multiple clients, `LISTEN`/`NOTIFY` push subscriptions, full lineage-filter-to-SQL compilation.         |

Swapping stores is a layer swap — the rest of your code (registry, commands,
chains, queries) is store-agnostic, and the same registry and
`EventStore` service type work against all three.

The key-value store (`graph-eventstore/kv`) is removed until 0.2, which rebuilds
it on the 0.1 store contract.

> **Note:** the Postgres store's live subscription uses PostgreSQL
> `LISTEN`/`NOTIFY`. If you put PgBouncer in front of it, use session mode
> (or skip PgBouncer) for the event-store connection — transaction mode
> returns connections to the pool between transactions and silently drops
> the `LISTEN` registration.

## Commands and requirements

A command is one definition object from the registry's kit: its input (plain
fields; the library makes the struct), the requirements it checks, the tags
it may append, and a handler that builds a `DraftEventChain`. A requirement
is a condition on a query's answer, named once.

```ts
import { Model, type ErrorsOf, type InputOf } from "graph-eventstore"

const { Command, Requirement, Query, Filter, Id, refuse } = Model.kit(registry)

const OpenLoans = Query.make("OpenLoans", {
	description: "A book's open loans.",
	params: { book: Id("BookAdded") },
	sources: ({ book }) => Filter.tag("BookLoaned").tracesTo(book, { via: "book" }),
	fold: (f) => f.count(),
})

const BookIsAvailable = Requirement.make("BookIsAvailable", {
	over: OpenLoans,
	holds: (loans) => loans === 0,
	otherwise: refuse("BookAlreadyLoaned", "This book is already on loan."),
})

const LoanBook = Command.make("LoanBook", {
	description: "Loans a book to a member; refused if the book is on loan.",
	offline: false,
	// `Id.existing(tag)` decodes only an id of an event of that tag the store holds.
	input: { book: Id.existing("BookAdded"), member: Id.existing("MemberRegistered") },
	requires: (input) => [BookIsAvailable.for({ book: input.book })],
	emits: ["BookLoaned"],
	handle: (input, chain) =>
		chain.add("loan", {
			tag: "BookLoaned",
			payload: {},
			backlinks: { book: input.book, member: input.member },
		}),
})

// The model lists its commands and queries once and holds the commands by
// name: `Library.commands.LoanBook`. A name listed twice is a `ModelInvalid`.
const Library = Model.make("Library", { events: registry, commands: [LoanBook], queries: [OpenLoans] })
type LoanInput = InputOf<typeof Library.commands, "LoanBook"> // { readonly book: EventIdBrand<"BookAdded">; readonly member: … }
type LoanErrors = ErrorsOf<typeof Library.commands, "LoanBook"> // "BookAlreadyLoaned"
// EmitsOf<…> is "BookLoaned"; ReplyOf<…> is the `reply` schema's type, `undefined` here.
```

**Required:** `description` (the OpenAPI operation's and the MCP tool's),
`offline` (may it be decided on a replica that cannot reach the others?),
`input`, `emits`, `handle`. **Optional:** `requires` (default: none), `reads`
(other events the handler reads, by key), `advisory`, `reply`,
`retryOnConflict`, `limits`. `handle` returns the chain, or an Effect of it
when it reads a service (`Effect.service(Actor)`); the service then joins
what running the command needs. Appending a tag outside `emits` does not
compile.

A command that only records a fact is derived from the event:
`Command.record(tag, { offline, description?, requires? })`. Its name is the
tag; its input is the event's payload fields and backlinks, flat (a required
backlink an `Id.existing` of its tag, a union one an id of any member, an
optional one an optional field); it appends that one event, named by the tag
in camel case. Its description defaults to "Records " and the event's
description. In the Api it is an ordinary command, under the tag.

```ts
// Registry.define({ … CourierOnboarded: { payload: { name: S.String }, backlinks: { depot: "DepotOpened" },
//   oneFactPer: ["name"], description: "a courier's onboarding at a depot" } … })
const CourierOnboarded = Command.record("CourierOnboarded", { offline: true })
// input { name, depot }; ids.courierOnboarded; "Records a courier's onboarding at a depot."
```

`requires` is a function of the input, but **its list is the same for every
input; only the parameters differ**: the library calls it once, when the
command is defined, to read the requirements' names (the Api documents a
command's refusals from them), and a run whose list differs dies with a
defect naming the command. A requirement from another domain's kit may be
listed too (a rule one domain owns over its own tags): it runs over the one
store.

A requirement's filtered reads are **deduplicated and memoized** within one
command execution: two requirements (or a requirement and a `reads` entry)
that read the same lineage filter read it once, not twice. Requirements only
ever see the command's **input** plus whatever their filters pull from the
store — this is the rule of thumb for the whole library: _if it's about
event relationships, the DAG enforces it; if it's about payload contents,
a requirement enforces it._ A backlink guarantees its parent event exists,
scoped and ordered correctly — it says nothing about that parent's current
state (not retracted, not superseded), which is what requirements like
`BookIsAvailable` check.

A command runs with `Commands.run(command, input)`, as a query runs with
`Queries.run(query, params)`: it succeeds with what the command appended
(`ids` by the name given in the chain, `all` in chain order, `appended` what
this call stored, and the commit token `position`) and fails with its
refusal (`RequirementFailed`), typed. (A command's own `execute` keeps the
refusal as a value, a `Result`, for the Api, which answers it rather than
failing.)

Note one thing that surprises people the first time: two calls to the same command with **identical** payload,
backlinks and timestamp produce the **same event id** (content-addressed) —
that's a feature (two devices recording the same fact converge on one
event), not a duplicate-submission bug, so a demo meant to show a rejected
_second_ attempt needs that attempt to actually differ (see the Tom/Mary
example in `examples/library-loans.ts`).

## Limits and status

- **Beta, RouteLab-internal today.** This code has run production write and
  sync traffic inside RouteLab since 2026, but it has not shipped a single
  npm release, has no independent semver history, and its test suite today
  runs inside RouteLab's monorepo (some integration tests need a real
  Postgres; most do not).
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
  in-memory and declarative), projector leases and setup, the
  replication/sync protocol and its ports (`SyncServer`, `SyncClient`,
  `SyncQueue`, `SyncInbox`, `SyncStatus`, `Replicator`, `ReplicationStream`,
  `PushScheduler`, …) and `DisplayAlias` (DR-15). They stay in the source
  tree, compiled and tested, but no entry point exports them: the root
  (`graph-eventstore`) exports what a model is written and run with,
  `./store` the store contract (readers, writers, positions, capabilities,
  the draft event chain, filters as data, hashing, store errors) for store
  packages and code that appends or reads directly, and `./memory` the
  memory store;
  `graph-eventstore-sqlite` and `graph-eventstore-postgres` are the SQL
  stores. The `./internal` entry is the store packages' kit, not public API.
  Sync is rebuilt in 0.2, projections in 0.3.
- **Package names:** the unscoped `graph-eventstore` and
  `graph-eventstore-*` names of `docs/architecture/release.md` §4; the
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
