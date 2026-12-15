# Filters, queries and reducers

Read at `bfffa9d5`. From the kit: `Filter.tag`, `Filter.or`, `Filter.and`, `Query.make`, `Query.describe`, `Id`,
`Id.existing`. From the root: the namespace `Queries` (`run`, `watch`, `FoldCache`, `Answer`, `CommitToken`,
`RunOptions`, `WatchOptions`), the namespace `Filter` (the registry-first functions), the namespace `Reducers`
(types and two errors), and the types `Query`, `AnswerOf`, `Fold`. `causalog/store` holds filters as data
(`FilterExpr`, `LineageEventFilter`, `makeLineageEventFilter`, `filterMatcher`). Compiler messages are tsgo
against the built `dist/`; run-time messages were triggered on the memory store.

Decided and not argued with here: filters combine only through explicit combinators; `Filter.tag("A", "B")` means
any of the tags (DR-B); role paths `via` and path-free `anyRole` (DR-06); no `Filter.not` (DR-01); the query is
the one read concept (DR-07); reducers and JSON-shaped answers (DR-79, DR-77); positions are opaque.

## What reads well

- **A leaf is a sentence**: `Filter.tag("PackageScanned").tracesTo(pkg, { via: "assignment.package" })`
  (`Company.ts:136`). `via` is completed by the editor and a wrong path is a short, exact error:
  `Type '"no.such.path"' is not assignable to type '"book" | "member"'`.
- **A query is four nouns**: `description`, `params`, `sources`, `fold`. `fold: (f) => f.count()`,
  `f.exists()`, `f.list(…)` need no explanation.
- **The reducers read as what they compute**: `f.set("CaseOpened", "id").exclude("CaseResolved", "case")`
  (`Company.ts:197`), `f.all({ assignments: f.count(), courier: f.latest("PackageAssigned", "parents.courier") })`.
  `f.all` follows `Effect.all`'s meaning for a record.
- **`Queries.run(query, params)` and `Queries.watch(query, params)`** differ by one word and return an Effect and a
  Stream of the same `Answer`. `{ after: result }` for read-your-writes is the right size.
- **A printed query type is short**: `Query<"LoansOfBook", { readonly book: EventIdBrand<"BookAdded"> }, readonly
  (…)[], …>`: name, parameters, answer.
- **Run-time filter refusals say what to write instead**: "`PackageRegistered` is named through two different
  paths; write Filter.and of two filters, one per path" (`Filter.ts:212`).

## What does not

### 1. Two `Filter`s with one name and different signatures

```ts
const { Filter } = Model.kit(library)
Filter.tag("BookLoaned")                 // the kit's: tags first

import { Filter } from "causalog"
Filter.tag("BookLoaned")                 // the root's: the registry first
// error TS2554: Expected 2-3 arguments, but got 1.
```

The error does not say which argument is missing or that another `Filter` exists. `Filter.ts`'s own header admits
the split in a parenthesis ("`Filter.tag` here is the kit's … the free function takes the registry first"). An
editor's auto-import offers the root one. The same holds for `Requirement.make`. `Command` and `Query` have no
root value at all, so the pattern is not even uniform.

### 2. The decided spelling `Filter.tag("A", "B")` does not compile

DR-B: "`Filter.tag("A", "B")` means any of the tags". Shipped (`Query.ts:174`): `tag(tags: T | ReadonlyArray<T>,
options?)`, so the second string is read as the options object:

```
Filter.tag("BookLoaned", "BookReturned")
error TS2559: Type '"BookReturned"' has no properties in common with type 'TagOptions<DefinedRegistry<EventsOf<{
readonly Catalog: { readonly BookAdded: { … } … }>>, "BookLoaned">'.
```

The working form is `Filter.tag(["BookLoaned", "BookReturned"])` (33 uses in the repository). The decision
register, `target-api.md` §2 and the task statement for this critique all write the variadic form; the JSDoc in
`Model.ts:13` and `Query.ts:12` writes the array form.

### 3. A list means "any" in two places and "all" in the third

| Call | Several values mean |
|---|---|
| `Filter.tag(["A", "B"])` | any of the tags |
| `.only(a, b)` | any of these ids |
| `.tracesTo([x, y], { via })` | **all** of them: an event tracing to both (`Filter.ts:123`, `LineageEventFilter.ts:15`) |

And the three take their lists three ways: an array, rest arguments, an id or an array. A reader of
`.tracesTo([depotA, depotB], …)` will assume "either depot". The JSDoc says "one id, or several: all of them" in
five words; the call site says nothing.

### 4. Three places to narrow by payload or time

`.where({ reason: "duplicate" })` is equality on the encoded payload. Anything else is the second argument of
`Filter.tag`: `Filter.tag("ParcelWeighed", { payload: { ">": [{ var: "weight" }, 20] } })`, raw JSON Logic. A time
window is `Filter.tag(tag, { occurredAt: window })`, also the second argument, although `target-api.md` §2 has it
as the method `.window({ from, to })`. So narrowing is two methods (`tracesTo`, `only`), one method with half the
power (`where`), and two options. The JSON Logic form is the only place in the model author's API where the
answer to "greater than" is a different language.

### 5. `Queries.run` validates nothing, and takes the opposite input convention from `Commands.run`

`Queries.run` takes decoded parameters; a plain string where an id goes does not compile (good). It never decodes
them, so anything that reaches it untyped (a route handler, JavaScript, a cast) fails inside the filter builder:

```
Queries.run(LoansOfBook, { book: 42 } as any)   // or {}
TypeError: ancestor is not iterable
    at Object.tracesTo (dist/chunk-ZGQBOS4Q.js:781:85)
    at Object.sources (examples/getting-started/src/commands.ts:24:29)
```

The query holds its parameters' schema (`query.params`) and does not use it here. `Commands.run` takes the
encoded input and decodes it. There is no stated way to turn a string from a URL into an `EventIdBrand<"BookAdded">`
for a query; the kit's `Id("BookAdded")` is a schema, so the answer is `S.decodeUnknownSync(Id("BookAdded"))(text)`,
written nowhere. The running reference example does not know it either: it holds ids as strings and casts
(`examples/company/src/Story.ts:206-210`):

```ts
const scans = (yield* Queries.run(Scans, { pkg: pkg as never })).value
const timeline = (yield* Queries.run(PackageTimeline, { pkg: pkg as never })).value
```

### 6. `sources` has two forms and the author must know the engine to pick

```ts
sources: ({ pkg }) => Filter.tag("PackageScanned").tracesTo(pkg, { via: "assignment.package" }),        // probed
sources: { template: (p) => Filter.tag("PackageAssigned").tracesTo(p.pkg, { via: "package" }) },        // read
```

`Company.ts:108-115` needs eight comment lines to say when to use which ("the queries requirements are over give
their sources as a template … so what a command pins through them is read … without running the command. The
others keep the function form, which is probed"). The two lambdas are identical in body. The library already
knows when a function is not a template: it throws "the template reads its parameter … Write sources as a
function of the parameters instead" (`SourceTemplate.ts:50`).

### 7. `bound` is required by a warning and enforced by nothing

`bound: { events: 100 }` is on every query of both examples because `Model.make` warns without it. `Query.ts:96`:
"Declared only in 0.1 … `run` does not yet refuse beyond it." An author who writes `bound: { events: 100 }` reads
it as a limit. It is a note.

### 8. The answer is wrapped; the names for "where the store is" multiply

`(yield* Queries.run(q, p)).value`: every read unwraps `Answer`. That is defensible (the frontier matters), but
the vocabulary around it is five words for neighbouring things: `position` (a command's result), `frontier` (an
answer's), `CommitToken` (`{ position }`), `upTo` and `after` (options), `head` (`Sequenced`), plus `from` in
`watch`. `{ after: result }` works only because a command's result happens to have a `position` property; nothing
names that contract at the call.

### 9. Selectors are strings in a second mini-language

`f.latest("PackageAssigned", "parents.courier")`, `"id"`, `"payload.at"`, `list({ at: "payload.at" })`. They are
typed and completed, which is good. They are also the fourth notation for "a path": `via: "assignment.package"`
(backlink keys only), `"parents.courier"` (a property path into the event), JSON Logic's `{ var: "weight" }`
(relative to the payload), and `agree`'s `path.assignment.courier` (property access). `.exclude("CaseResolved",
"case")` takes a bare backlink key where `latest` would take `"parents.case"`.

### 10. Naming at the edges

- `Queries.FoldCache.memory()` is a Layer (`FoldCache.ts:92`); Effect's name for that is `layerMemory`
  (`research-notes.md` A3). `FoldCache.makeMemory` sits beside it.
- The root exports `AnswerOf` and not `ParamsOf` (it is in `causalog/internal`).
- `Reducers` exports `ReducerValueNotInteger` and `ReducerKeyUnresolved`: neither ends in `Error`, both begin with
  the namespace's name (`Reducers.ReducerKeyUnresolved`).
- `Query.describe(query)` returns Cypher/GQL text; `Registry.describe(registry)` returns data.
- Module headers show `queryKit(libraryRegistry)` (`Query.ts:7`), a function only `causalog/internal` exports;
  the public spelling is `Model.kit`.
- A filter is data plus methods on its prototype; spreading one loses them, and the refusal is "Filter: narrow a
  filter Filter.tag made, not a copy of one" (`Filter.ts:175`), which names the symptom.
- `Filter.tag("Nope")` is refused by the type (printing the registry) and accepted at run time.
- `{ anyRole: "BookAdded" }` repeats the tag the id already carries; `target-api.md` wrote `{ anyRole: true }`.

## Proposed shape

**One `Filter`, one `Requirement`: the kit's (FL-1).** Remove the root's value exports `Filter` and `Requirement`
(keep their types under the same names). The registry-first functions stay in `causalog/store` for store authors
as `makeFilter`-style names that cannot be mistaken for the kit's.

**`Filter.tag` is variadic, as decided (FL-2).**

```ts
// before
Filter.tag(["BookLoaned", "BookReturned"]).tracesTo(book, { anyRole: "BookAdded" })
Filter.tag("ParcelWeighed", { payload: { ">": [{ var: "weight" }, 20] }, occurredAt: window })
// after
Filter.tag("BookLoaned", "BookReturned").tracesTo(book, { anyRole: true })
Filter.tag("ParcelWeighed").where({ weight: { gt: 20 } }).within(window)
```

Every narrowing is a method (`tracesTo`, `only`, `where`, `within`); `where` takes equality or a small operator
record (`gt`, `gte`, `lt`, `lte`, `in`, `ne`) that compiles to the JSON Logic the stores already evaluate; raw JSON
Logic stays reachable as `.wherePredicate(rule)` for what the record cannot say. The array form is removed, not
kept beside the variadic one.

**Say "all" or "any" at the call (FL-3).**

```ts
.tracesTo(depot, { via })                    // one ancestor
.tracesToAll([depotA, depotB], { via })      // today's array meaning
.tracesToAny([depotA, depotB], { via })      // sugar for Filter.or of two leaves
```

**`run` decodes; both `run`s take the same convention (QR-1, with CM-3).**

```ts
// after: a wrong or missing parameter, from any caller
Queries.run(LoansOfBook, { book: 42 })
// fails with InvalidInput { query: "LoansOfBook", at: ["book"], message: "expected the id of a BookAdded" }
```

and the kit's `Id` gains the one-liner every route handler needs: `Id("BookAdded").parse(text)` (an `Effect`
failing with `InvalidInput`) and `.parseSync`.

**One `sources` (QR-2).** `sources: (p) => …` only. `Query.make` calls it once with slots; if that succeeds the
query has a template, if it throws the "reads its parameter" refusal it is kept as a function and
`Model.make` warns that a requirement over it cannot be read statically. The `{ template }` wrapper and the eight
comment lines go.

**`bound` says what it is (QR-3).** Either enforce it in `run` (fail with `QueryBoundExceeded`) or name it
`expects: { events: 100 }` until it is enforced.

**One position vocabulary at the call (QR-4).** `Queries.run(q, p, { after: result })` documented as taking
"anything with a `position`", typed as `Queries.At` (`{ position }`), and the words `frontier`/`head`/`position`
defined once in a glossary; `Answer.frontier` renamed `position` so a query's answer can itself be passed as
`{ after }` or `{ upTo }`.

## Ideas

| Id | Idea | Cost | Breaks API? | Confidence | Finding |
|---|---|---|---|---|---|
| FL-1 | Remove the root's free `Filter` and `Requirement` values; the kit's are the only ones a model author can import | S | yes | high | 1 |
| FL-2 | `Filter.tag("A", "B")` variadic (DR-B as written); options become methods (`.within`, `.where` with operators) | M | yes | high | 2, 4 |
| FL-3 | `tracesToAll` / `tracesToAny` for several ancestors; `tracesTo` takes one | S | yes | med | 3 |
| FL-4 | Run-time tag and path checks in `Filter.tag` with the same words as the type errors; spread-safe filters (methods as own non-enumerable properties) | S | no | med | 10 |
| FL-5 | `{ anyRole: true }`; the tag comes from the id's brand | S | yes | low | 10 |
| QR-1 | `Queries.run`/`watch` decode their parameters and fail with `InvalidInput`; `Id(tag).parse` | S | additive | high | 5 |
| QR-2 | One `sources` form; the template is detected, not declared | M | yes (removes a form) | med | 6 |
| QR-3 | `bound` enforced, or renamed until it is | S | yes | med | 7 |
| QR-4 | `Answer.position`; a named `{ position }` type accepted by `after`/`upTo`; a glossary for position, frontier, head | S | yes | med | 8 |
| QR-5 | One path notation: selectors accept `"backlinks.case"` wherever a backlink key is meant; `exclude(tag, "backlinks.case")` | S | yes | low | 9 |
| QR-6 | `FoldCache.layerMemory`; export `ParamsOf` beside `AnswerOf` (or `Queries.ParamsOf/AnswerOf`); reducer errors renamed without the stutter | S | yes | high | 10 |
| QR-7 | Module headers use `Model.kit`, not `queryKit`; `Query.describe` renamed `Query.toCypher` | S | yes (rename) | med | 10 |

## Where the shipped API diverges from target-api.md

- §2: `Filter.tag("PackageScanned", "CaseOpened", "CaseResolved")` variadic, and `.window({ from, to })`. Shipped:
  an array, and an `occurredAt` option. `{ anyRole: true }` shipped as `{ anyRole: "Tag" }`.
- §3: `params: S.Struct({ … })` became plain fields (better); `materialize:`, `Query.accelerate` and
  `Materialize.*` are not built (0.3); `Queries.watch` is built.
- §3 has no `{ template }` form and no `bound`; both shipped.
- §4: `Queries.run(q, p, { after: result.token })`; shipped as `{ after: result }` (the result is the token).

## Not verified

- QR-2's detection was not prototyped; a `sources` function with a conditional on a parameter would be called
  once with a truthy slot and must be recognised as "reads its parameter" (the slot proxy already throws on
  coercion, `SourceTemplate.ts:50`, but a bare truthiness test may not trip it).
- FL-2's operator record against DR-02's null and missing-field semantics.
- `Queries.watch` was read, not run.
