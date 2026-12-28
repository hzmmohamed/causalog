---
title: Reducers and query patterns
---

# Reducers and query patterns

A query has two halves: its **sources** say which events it reads (a lineage, a tag, a payload condition), and
its **fold** says what it answers from them. [Step 4](./queries) used the two simplest folds, `list` and `exists`.
This page is the rest of the fold kit: **reducers**, folds that are data rather than functions, which the library
can check, print, compile to SQL and keep incrementally, and the patterns their sources print as. The decisions
behind them are DR-75 to DR-79 in the repository's
[decision register](https://github.com/hzmmohamed/causalog/blob/main/docs/decisions/README.md).

## The fold kit

A query's `fold` is a function of the kit, `fold: (f) => …`. Its members:

| Member | Answers | When nothing matched |
|---|---|---|
| `f.exists()`, `f.exists(tag)` | whether any event (of that tag) was selected | `false` |
| `f.count()`, `f.count(tag)` | how many | `0` |
| `f.sum(tag, selector)` | the sum of a field of integers (a value that is not a safe integer is a defect, `Reducers.ValueNotInteger`) | `0` |
| `f.min(tag, selector)`, `f.max(tag, selector)` | the least or greatest value of a number, string or date field | `Option.none()` |
| `f.latest(tag, selector)`, `f.first(tag, selector)` | the value at the event with the greatest or least `(occurredAt, id)` | `Option.none()` |
| `f.set(tag, selector)` | the distinct values of a string, number or boolean field, sorted | `[]` |
| `reducer.exclude(revoker, via)` | the reducer over only the events that no `revoker` event backlinks through `via` | the reducer's own |
| `f.all({ … })` | a record of reducers, each answered over the same events | each field's own |
| `f.groupBy(target, via, inner)` | the inner reducer (or record of reducers) per event of the `target` tag, keyed by its id | `{}` |
| `f.list(map)`, `f.list({ … })` | one entry per event, in `(occurredAt, id)` order | `[]` |
| `f.reduce(initial, step)` | any value, folded event by event in `(occurredAt, id)` order | `initial` |

A **selector** is a typed string naming what a reducer reads of an event: `"id"`, `"occurredAt"`,
`"payload.<field>"` or `"backlinks.<backlink>"`. The kit checks it against the tag, so a misspelt field does not
compile. An absent or `null` value contributes nothing.

**`exclude` is how a negating event is read.** A return negates a loan, a revocation a grant: `f.set("BookLoaned",
"id").exclude("BookReturned", "loan")` is the loans that no return backlinks. Whether an event is excluded depends
only on which events exist, never on their times, so a return that arrives before its loan (or long after) gives the
same answer. One revoker is enough, and nothing brings the event back.

**`groupBy` keys by an ancestor.** `f.groupBy("BookAdded", { BookLoaned: "book" }, f.count())` counts loans per
book: for each tag the sources select, `via` names the backlink path from it to the key's tag, checked step by step
by the types. A path that does not reach the target, or an inner reducer over a tag with no path, is refused by
`Model.make` (`ReducerPathMissing`). A `groupBy` is a fold, not a reducer, so it cannot sit inside `all` or another
`groupBy`; neither can `list` or `reduce`.

```ts example
import { Effect, Schema as S } from "effect"
import { Model, Queries, Registry } from "causalog"

export const library = Registry.define({
	Catalog: {
		BookAdded: { payload: { title: S.String }, oneFactPer: ["title"] },
		MemberRegistered: { payload: { name: S.String }, oneFactPer: ["name"] },
	},
	Lending: {
		BookLoaned: {
			payload: { day: S.String },
			backlinks: { book: "BookAdded", member: "MemberRegistered" },
			oneFactPer: ["book", "member", "day"],
		},
		BookReturned: { payload: {}, backlinks: { loan: "BookLoaned" }, oneFactPer: ["loan"] },
	},
})

const { Query, Filter, Id } = Model.kit(library)

/** A book's id, named once through the kit: the tag is completed and checked. */
export const BookId = Id("BookAdded")
export type BookId = typeof BookId.Type

/** A book's loans: how many there were, which are still open, and who borrowed it last. */
export const BookLoans = Query.make("BookLoans", {
	description: "A book's loans: how many, which are open, and the last borrower.",
	params: { book: BookId },
	sources: ({ book }) =>
		Filter.or(
			Filter.tag("BookLoaned").tracesTo(book, { via: "book" }),
			Filter.tag("BookReturned").tracesTo(book, { via: "loan.book" })
		),
	fold: (f) =>
		f.all({
			loans: f.count("BookLoaned"),
			open: f.set("BookLoaned", "id").exclude("BookReturned", "loan"),
			lastBorrower: f.latest("BookLoaned", "backlinks.member"),
		}),
	bound: { events: 1_000 },
})

/** How many times each book was loaned, keyed by the book's id. */
export const LoansPerBook = Query.make("LoansPerBook", {
	description: "How many times each book was loaned.",
	params: {},
	sources: () => Filter.tag("BookLoaned"),
	fold: (f) => f.groupBy("BookAdded", { BookLoaned: "book" }, f.count()),
	bound: { events: 100_000 },
})

/** The open loans of a book, answered from a fold-state cache when one is provided. */
export const openLoans = (book: BookId) =>
	Queries.run(BookLoans, { book }).pipe(
		Effect.map((answer) => answer.value.open),
		Effect.provide(Queries.FoldCache.layerMemory())
	)

/** The same, for a book's id as text (a request's parameter): `BookId.parse` turns it into an id. */
export const openLoansOf = (text: string) => BookId.parse(text).pipe(Effect.flatMap(openLoans))
```

`BookId.parse(text)` checks that the text has an event id's form and gives it typed as a book's id, or fails with
`InputInvalid` naming the tag; `BookId.parseSync(text)` returns the id or throws that error. Neither reads the
store, so a member's id passes too: a command's input that must name a stored book is `Id.existing("BookAdded")`.

After a book is loaned twice and returned once, `BookLoans` answers `{ loans: 2, open: [<the second loan's id>],
lastBorrower: Option.some(<the member's id>) }`, and `LoansPerBook` answers `{ <the book's id>: 2 }`. On the wire
(an `Api`'s answer), an `Option` is the value or `null`.

## Why reducers: order independence, by construction

Two replicas that hold the same events must give the same answer, whatever order the events arrived in. Every
reducer is built to: `exists`, `min`, `max`, `latest`, `first`, `set` and anything under `exclude` are
semilattices (merging in any order, or twice, changes nothing), and `count` and `sum` count each event id once.
`latest` and `first` break ties of time by the event's id, so two events at the same instant never answer
differently on two replicas.

`f.reduce(initial, step)` is the escape hatch for a fold the kit cannot express. The library cannot analyse a
function, so `Model.make` warns about it (`QueryFoldUnanalysed`): it is answered in memory only, with no SQL, no
fold state kept beyond one process and no witness, and its order independence is for
[`Verify`](./verify) to check by running it over many arrival orders. Prefer a reducer wherever one fits.

A reducer's answer can be **explained**: `Queries.run(query, params, { explain: true })` answers with the reference
engine and adds a `witness`, the events that decided each part of the answer: the event chosen by a `latest`,
every event a `count` counted, the events an `exclude` left out with the revoker of each.

## Where a fold runs: in memory, in SQL, or from a cache

`Queries.run` chooses how to answer, and every way gives the same value:

1. **From a fold-state cache.** With `Queries.FoldCache.layerMemory({ capacity? })` provided (10,000 entries by default,
   the least recently used evicted first), a run keeps the fold's state at the frontier it read up to, and the
   next run of the same query and parameters folds only the events after it. The cache holds fold states, never
   answers, keyed by the query's fingerprint, its fold and its parameters. A host that deletes events clears it.
2. **In one SQL statement.** On Postgres and SQLite (3.44 or later), a fold made of reducers compiles to a single
   `SELECT … GROUP BY` over the store's table, with every field path and literal bound as a parameter. A fold-state
   cache in context takes precedence over SQL.
3. **In memory**, by the reference engine, folding the selected events in `(occurredAt, id)` order. The memory
   store always answers this way, and so does any fold that has no SQL form: `list`, `reduce`, and a reducer that
   reads a field of a tag with a payload revision, a tag with added backlinks, or (for `min`, `max`, `set` and
   `sum`) a field stored as JSON rather than as its value.

Each run records which way it took: the span's `query.engine` attribute, and for the cache its outcome (`miss`,
`advanced`, `refold`, `dropped`, `behind`) as `foldCache.outcome` and the `causalog_fold_cache_total` metric.

## Sources and their template

A query's sources are a function of its parameters, `sources: ({ book }) => …`. When the query is made,
`Query.make` calls the function once with a stand-in for each parameter, and if the stand-ins go only where an id
goes (`tracesTo`, `tracesToAll`, `only`), the filter it returns is the query's **template**: its shape, with the
parameters still to fill in. Sources that read a parameter's value (`book.length`, a template string, `.where({
title })`) throw on a stand-in, and sources that pass one anywhere else (a window's bound, `.within({ from: since
})`) leave it where no id goes: either way they have no template; that is not an error. A run always calls the
function.

The template is made once, when the query is made, so anything else the sources read is frozen into it then.
Sources that read the clock (`.within({ from: DateTime.nowUnsafe() })`) get a template holding the time the query
was made: a run reads the clock again, and under `Queries.shadow()` it differs from the template. Write such
sources so that they do not read the clock: take the time as a parameter (`params: { since: S.DateTimeUtc }`).

What a template buys is that the library knows the query's footprint without running it. `Model.make` reads the
tags a template selects directly, where for sources without one it calls `sources` on generated parameters to find
them out (and warns with `QuerySourcesUnprobed` when none of them work); a command whose requirements read only
queries with templates has a footprint known without probing anything.

A comparison reads nothing, so a stand-in cannot see it: sources written `loan === undefined ? A : B` get the
template of one branch. Under `Queries.shadow()`, the shadow read of tests, every `Queries.run` of a query with a
template checks that the function's filter for the parameters is the template filled in with them, and dies naming
the query when it is not. Sources that branch so are written to read the value they branch on, or split into two
queries.

## Printing a query as a pattern

`Query.toCypher(query)` prints a query as a graph pattern, in the notation of GQL and Cypher: parameters as
`$name`, sources as `MATCH` (an `or` as `CALL { … UNION … }`), and the fold as `RETURN`. For the two queries above:

```
CALL {
  MATCH (e:BookLoaned)-[:book]->(:BookAdded {id: $book}) RETURN e
  UNION MATCH (e:BookReturned)-[:loan]->(:BookLoaned)-[:book]->(:BookAdded {id: $book}) RETURN e
}
OPTIONAL MATCH (e)-[:member]->(member)
RETURN count(CASE WHEN e:BookLoaned THEN e END) AS loans, collect(DISTINCT CASE WHEN e:BookLoaned AND NOT EXISTS { (:BookReturned)-[:loan]->(e) } THEN e.id END) AS open, latest(CASE WHEN e:BookLoaned THEN member.id END) AS lastBorrower
// latest(x), first(x): x of the row with the greatest, least (e.occurredAt, e.id)
```

```
MATCH (e:BookLoaned)-[:book]->(k:BookAdded)
RETURN k.id AS key, count(e) AS value
```

It is for reading, not for running: nothing parses it back. An `Api` appends it to each exposed query's
description, so a client (an MCP tool, the OpenAPI document) sees what a query reads. A `reduce` prints as opaque,
and sources that compute with a parameter's value print as a comment instead.

## Bounds and materialisation

`bound: { events: n }` declares the most events a query may fold. Without a materialisation policy, `run` refuses
a query whose fold would read more with `QueryBoundExceeded`; `Model.make` warns about a query that declares
neither (`QueryUnbounded`), so that an unbounded fold is a choice someone made.

The policies (`Materialize.lazy()`, `warmOnActivity()`, `alwaysWarm()`) are on
[Queries](./queries#bounds-and-materialisation-policies). They are declarations for now: the layer that keeps a
reducer query's warm table in Postgres arrives with T45. Until then, the fold-state cache above is how a host avoids
folding the same history twice.
