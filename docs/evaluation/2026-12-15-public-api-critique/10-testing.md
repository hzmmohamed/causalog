# Testing: `@causalog/testing`

Read at `bfffa9d5`. Part of [the public API critique](../2026-12-15-public-api-critique.md).

| Entry | Exports (from `api/causalog-testing.api.md`) |
|---|---|
| `.` | 27: namespaces `Verify`, `Story`; functions `runConformance`, `runDifferential`, `differential`, `compare`, `describeUnionPathAgreementContract`, `seedLibrary`, `testActor`; values `libraryRegistry`, `everyCapability`, `noCapability`, `BOOK`, `MARY`; class `DifferentialMismatch`; twelve types |
| `./laws` | 11 namespaces: `Explore`, `History`, `Lock`, `OrderIndependence`, `Orders`, `Replicas`, `Report`, `Rewrite`, `Rules`, `Shrink`, `StoreLaws` (about 85 functions and classes between them) |
| `./sync` | 2 namespaces: `SyncLaws`, `SyncReplicas` |

Three audiences share the package: an application author (`Verify.model`, `Story`), a store author
(`runConformance`, `runDifferential`, `StoreLaws`), and the library's own tests (the fixtures, the engine under
`./laws`). The root entry serves all three at once, and that is the root of most findings below.

`api-ergonomics.md` §5.4 (P13, todo AE14, after 0.1) already proposed named budgets and each check callable on
its own. That finding stands unchanged; this file cites it and adds what it did not cover.

## What reads well

- **`Verify.model(Library, verifyOptions)`** is one line in a test and it is the library's strongest claim
  (`examples/getting-started/test/verify.test.ts:16`). The module comment's rule, "a pass means the whole check
  was done", with anything cut short failing unless `allow: { truncated: true }`, is the right default and is
  stated where a reader finds it (`packages/testing/src/Verify.ts:41-48`).
- **The failure is the report.** `VerifyFailed.message` is the report's text, so a failing test prints the
  counterexample without the author formatting anything; `ModelReport.counterexamples[].story` is source text
  that fails the same way when pasted (`Verify.ts:183-194`).
- **The setup is written as the commands a client runs** (`examples/company/src/Checks.ts:17-24`): no chain,
  no fixture language.
- **`Story.make(Library).given(…).when("LoanBook", …).then({ bl1: "BookLoaned" }).run()`** reads aloud, and it
  is strict: a `when` with no outcome asserted fails. The thenable trap of a `.then` method is handled (a
  function argument throws "a story is not a promise; run it with `.run()`", `Story.ts:149`).
- **`CapabilitiesOf<Caps>`** ties the conformance flags to the store layer's type, so a store cannot claim a
  capability it does not provide (`conformance/capabilities.ts:33-39`).
- **`Rule.always` / `Rule.stable` / `Rule.sometimes` with `underMerge`** match `target-api.md` §7 word for word,
  and the report uses the same words.

## What does not

### 1. `Verify` is one function; the four checks the target names do not exist under it

`target-api.md` §7 shows `Verify.model`, `Verify.orderIndependent(query, { registry })`, `Verify.converges`,
`Verify.contract(Postgres.layerTest, { registry })` and `Verify.evolves({ from, to })`. The namespace exports
`model`, `encodeSummary`, the error and the types (`Verify.ts:88-368`). The four exist at engine level, under
other names and another entry point:

| Target | Where it is today |
|---|---|
| `Verify.orderIndependent(query)` | `OrderIndependence.orderIndependent` in `@causalog/testing/laws` |
| `Verify.converges(…)` | `StoreLaws.convergence`, `Replicas.converge` |
| `Verify.contract(layer)` | `runConformance(name, layer, capabilities, knownBugs, views, options)` at the root |
| `Verify.evolves({ from, to })` | `StoreLaws.evolution`; `SyncLaws.evolutionAcrossReplicas` in `./sync` |

An agent asked "check that this query is order-independent" searches `Verify.` and finds nothing. This is
`api-ergonomics.md` §5.4's second bullet; it is repeated here because it is the largest gap between the
target and the shipped surface in this package.

### 2. The budget is thirteen numbers under names that mean something else

```ts
export const verifyOptions = {
  setup, probeSetup,
  commands: { depth: 2, staleness: 1 },
  replicas: { count: 2, schedules: 4, steps: 6, seed: 1 },
  walks: { count: 8, length: 4, seed: 1 },
  orders: { histories: 4, maxEvents: 6 },
  storeLaws: { histories: 4, maxEvents: 6 },
} as const                                         // examples/getting-started/src/model.ts:42-50
```

Named budgets are P13. What P13 did not say:

- **`commands` is not the commands.** `Model.make` has `commands: [LoanBook, …]`; `Verify.model`'s `commands`
  is the exhaustive search's budget. `inputs` (per command name) and `queries` (per query name) *are* keyed by
  definitions. One options object, two meanings of the same plural noun.
- **Three seeds** (`replicas.seed`, `walks.seed`, `storeLaws.seed`) with three defaults (0, 1, 0), and
  `orders` takes its own through `Orders.ChooseOptions`. Replaying a failure means copying up to four numbers;
  the report does not print them as one line to paste.
- **`setup` and `probeSetup`.** The second exists so that footprint probing has an event for every id input
  (`Verify.ts:116`). It is the first thing a new model trips on, its name describes the mechanism rather than
  the need, and its comment is one line.
- A wrong key is caught by the compiler with a suggestion (`'dept' does not exist … Did you mean 'depth'?`),
  which is good; a guessed `budget: "small"` gets only `'budget' does not exist in type 'ModelOptions'`.

### 3. Three ways to ask "did it pass", and the examples use all three

```ts
expect(result.success.report.passed).toBe(true)                             // examples/company/test/verify.test.ts:15
expect(report.rules.results.every((r) => r.verdict._tag !== "Broken")).toBe(true)   // getting-started verify.test.ts:18
const merged = (result.failure as Verify.VerifyFailed).report.merge?.results.find(…)  // both, :22 and :46
```

`Verify.model` already fails when anything fails, so the first two assertions are redundant; the guide's own
test asserts on verdicts, which teaches that success alone is not enough. `report.report.passed` is a
`ModelReport` holding a `Report.Report`: two things called "report" one field apart. The cast
`as Verify.VerifyFailed` is in both examples and is not needed (a scratch check with tsgo: `result.failure` is
already `VerifyFailed`); examples are what agents copy.

### 4. `Story` has the model's types and uses its strings

```ts
Story.make(Library)
  .given((chain) => chain.add("ba1", { tag: "BookAdded", payload: { … }, backlinks: {} }))
  .when("LoanBook", { book: Story.ref("ba1"), member: Story.ref("mr1") })
  .then({ bl1: "BookLoaned" })                           // packages/testing/src/Story.ts:7-13
```

Scratch check (tsgo) against the company model:

```ts
Story.make(Company)
  .when("AssignPackag", …)                               // refused: not a command name
  .when("AssignPackage", { pakage: 1, courier: 1 })      // compiles: input is `unknown`
  .then({ a: "PackageAssignd" })                         // compiles: tags are `string`
  .refused("NoSuchRefusal")                              // compiles: refusal names are `string`
```

Only the command's name is typed, and its error prints the whole registry literal without listing the valid
names. Everything else fails when the story runs. The definitions carry all of it: `Commands.run(AssignPackage,
input)` types the input, `emits` lists the tags, `requires` the refusals. Three smaller things:

- a command is named by **string** here, by **value** in `Api.make({ expose })`, `Commands.run` and
  `CommandAtom.make`;
- `given((chain) => …)` hands the author a `DraftEventChain` from `causalog/store`, with `backlinks: {}`
  required, in a package whose other setup (`Verify`'s) is "the commands a client runs";
- `refused(…)` takes "the violated requirements' `errorTypeName`s" (`Story.ts:26`): the least guessable field
  name of the core, surfaced as a test's vocabulary.

### 5. `runConformance` takes six positional arguments, two of them about this repository

```ts
runConformance("in-memory store", Memory.layer, everyCapability, [], (registry) => Memory.layer(registry))
                                                        // packages/testing/src/test/MemoryConformance.test.ts:16
runConformance("SQLite store", sqliteTestLayer, everyCapability, [], sqliteViews, { reopen: sqliteReopen })
                                                        // packages/sqlite/src/test/SqliteGraphEventStore.test.ts:216
```

- `(name, layer, capabilities, knownBugs, views, options)`: four positions before the options object, and an
  interface with exactly those fields already exists (`ConformanceStore`, `conformance/store.ts:37`). `[]` at a
  call site says nothing.
- `knownBugs: ReadonlyArray<KnownGap>` where `KnownGap = BugId | TodoId`, template types `` `B${number}` `` and
  `` `T${number}` `` that index `docs/architecture/module-analysis.md` §2 and the rebuild plan
  (`conformance/capabilities.ts:68-80`). A third party writing a store cannot mark *its* known gap: a scratch
  call with `["bug"]` gives `Type '"bug"' is not assignable to type 'KnownGap'`. `BugId`, `TodoId` and `KnownGap`
  are root exports; the project's ticket numbering is part of the public API.
- It registers vitest suites as a side effect of being called (as do `runDifferential` and
  `describeUnionPathAgreementContract`), while `differential` returns a `Promise<void>` and `compare` an Effect:
  three execution styles in one row of exports. In an Effect library, a `Promise`-returning function with no
  `Promise` in its name is a trap (`differential.ts:144`).

### 6. One entry mixes "an Effect you run" with "a call that registers tests"

`Verify.model` and `Story.run` are Effects and run anywhere (the demo runs `Verify.model` in a browser tab).
`runConformance` calls `describe` and `it`. Both come from `@causalog/testing`, whose module graph imports
`@effect/vitest` at the top (`conformance/store.ts:1`, `differential.ts`), with `vitest` and `@effect/vitest` as
required peers. The browser demo works because bundlers drop the unused half (`sideEffects: false`); a plain
Node script that imports `Verify` to run a gate loads vitest, or fails if it is not installed. The names do
not tell the two kinds apart: `runConformance` (registers) beside `Story.run` (an Effect);
`describeUnionPathAgreementContract` (registers) beside `Rules.describe`, `Orders.describe`,
`StoreLaws.describeExpr`, `Story.describeFailure` (return text).

### 7. The fixtures are root exports with test-file names

`BOOK`, `MARY` (two object literals, the only SCREAMING_CASE values in the root of any package),
`libraryRegistry`, `seedLibrary`, `LibraryRegistry`, and `testActor`, whose whole body is
`export const testActor: typeof Actor.test = Actor.test` (`testActor.ts:13`): the same function under two names
in two packages. They exist for the conformance suite's own cases. In the root they look like the recommended
way to write an application's tests, and `seedLibrary` teaches `DraftEventChain.create(…).add(…)` with
`backlinks: {}` and a `ctx.refs` callback (`libraryRegistry.ts:26-33`), the store-level API the guide never
shows.

### 8. `./laws` is the engine, published

Eleven namespaces and about 85 exports, among them `Explore.snapshotAt`, `Explore.fixedClock`,
`History.draftsOf`, `Orders.singleSwap`, `StoreLaws.emptyTally`, `Report.line`. Nothing separates what a user
calls from what `Verify.model` calls internally, so all of it is under the 0.x compatibility promise.
Within it, one verb means five things: `Lock.check`, `OrderIndependence.check`, `Rewrite.check`, `Rules.check`
(and `Graph.check` in the Alchemy package) take different arguments and return different shapes, and two
namespaces are named like core ones (`Rewrite` here and `Rewrite` in `causalog`; `Rules` here and `Rule` there).
`Verify` re-exports `Lock` and `Report` (`Verify.ts:88`), so each has two homes, against the root entry's
"one home per name" rule.

The failure classes follow no pattern an agent could extend: `VerifyFailed`, `StoryFailed`, `RuleBroken`,
`DifferentialMismatch`, `StoreLawViolation`, `OrderDependence`, `Diverged`, `MergeContradiction`.

### 9. Verifying against a real store is not what the target shows

`target-api.md` §7: `stores: [Memory.layerTest, Sqlite.layerTest, Kv.layerTest]`. Shipped:
`stores: [{ name: "memory", layer: Memory.layer }]` (`Verify.ts:95-98`), where `layer` is
`(registry) => Layer<EventStore | …>`. No store package exports a `layerTest`; each store's test file builds its
own (`sqliteTestLayer`, `postgresTestLayer("conformance_events")`), so an application that wants "my model on
SQLite too" has to write the factory the store's own tests keep private. `layerTest` is also Effect's own
convention for this (`RpcTest`, `HttpApiTest`, `McpTest` in 4.2.1).

### 10. The guide covers one export

`docs-site/guide/verify.md` documents `Verify.model` in 38 lines. `Story` appears once, in a comparison page
(`docs-site/side-by-side.md:120`); `runConformance`, `runDifferential`, `./laws` and the fixtures appear in no
guide page. `stores.md:9` says every store "passes the same laws" without saying how a reader would run them
on a store of their own. The report's sections (*Checked*, *Reached*, *Sampled*, *By construction*, *Not
done*, *Left out*) are the vocabulary a failing run prints, and the guide does not define them.

## Proposed shape

### `Verify` (findings 1, 2, 3)

```ts
// before
const report = await Effect.runPromise(Verify.model(Library, {
  setup, probeSetup,
  commands: { depth: 2, staleness: 1 }, replicas: { count: 2, schedules: 4, steps: 6, seed: 1 },
  walks: { count: 8, length: 4, seed: 1 }, orders: { histories: 4, maxEvents: 6 },
  storeLaws: { histories: 4, maxEvents: 6 },
}))
expect(report.rules.results.every((r) => r.verdict._tag !== "Broken")).toBe(true)

// after
it.effect("the library keeps its rules", () =>
  Verify.model(Library, { setup, budget: "small", seed: 1 }))      // passes or fails with the report

Verify.rules(Library, { setup })                    // P13: each check alone, same report types
Verify.underMerge(Library, { setup })
Verify.orderIndependent(LoansOfBook)
Verify.stores(Library, [Memory.layerTest, Sqlite.layerTest])
Verify.evolves({ from: libraryV1, to: library })
```

- `budget: "small" | "default" | "thorough"` or `Verify.budget({ search: { depth, staleness }, replicas, walks,
  orders, stores })`; the search's group is named `search`, not `commands`.
- One `seed`; each check derives its own from it; a failing report ends with `replay: seed 1, budget small`.
- `probeSetup` becomes `setup`'s job: if `setup` returns the ids it made (as `examples/company/src/Checks.ts:23`
  already does), the prober has them; or name it `inputsFrom`.
- `ModelReport.report` renamed (`sections` or `lines`); the guide's test asserts nothing after the `yield*`.

### `Story` (finding 4)

```ts
// before
Story.make(Library)
  .given((chain) => chain.add("ba1", { tag: "BookAdded", payload: { … }, backlinks: {} }))
  .when("LoanBook", { book: Story.ref("ba1"), member: Story.ref("mr1") })
  .then({ bl1: "BookLoaned" })
  .when("LoanBook", { book: Story.ref("ba1"), member: Story.ref("mr2") })
  .refused("BookAlreadyLoaned")

// after: commands by value, as everywhere else; input, tags and refusals typed from the definition
Story.make(Library)
  .given(BookAdded, { title: "…", isbn: "…" }, { as: "book" })     // a command, like Verify's setup
  .given(MemberRegistered, { name: "Mary" }, { as: "mary" })
  .when(LoanBook, { book: Story.ref("book"), member: Story.ref("mary") })
  .then({ loan: "BookLoaned" })                                    // keyof emits
  .when(LoanBook, { book: Story.ref("book"), member: Story.ref("ali") })
  .refused(BookIsAvailable)                                        // the requirement, or its refusal's name, typed
```

The chain form of `given` stays for the printer (`fromCounterexample`), under a name that says it is the
low-level one.

### Store authors (findings 5, 6, 7, 9)

```ts
// before
import { runConformance, runDifferential, everyCapability } from "@causalog/testing"
runConformance("SQLite store", sqliteTestLayer, everyCapability, [], sqliteViews, { reopen: sqliteReopen })
describe("SQLite store: differential", () => { runDifferential("SQLite store", (r) => sqliteTestLayer(r)) })

// after: its own entry (vitest loads only here), one options object, gaps as free text
import { Conformance } from "@causalog/testing/store"
Conformance.suite({
  name: "SQLite store",
  layer: Sqlite.layerTest,
  capabilities: Conformance.everyCapability,
  views: sqliteViews,
  reopen: sqliteReopen,
  knownGaps: [{ case: "subscribe resumes after a gap", because: "issue #212" }],
})
Conformance.differential({ name: "SQLite store", layer: Sqlite.layerTest })
```

- `@causalog/testing` root: `Verify`, `Story` and their types only; no vitest import; `vitest` and
  `@effect/vitest` become optional peers needed by `./store`.
- The library fixture (`libraryRegistry`, `seedLibrary`, `BOOK`, `MARY`) moves to `./store` or to an internal
  module; `testActor` goes (it is `Actor.test`).
- `Memory.layerTest`, `Sqlite.layerTest`, `Postgres.layerTest(options)`: each store package exports the
  factory its own tests use.
- `./laws` either becomes `./internal` (as the core's is) or is cut to what a user is meant to call, with the
  rest unexported.

## Ideas

| Id | Idea | Cost | Breaks API? | Confidence | Finding |
|---|---|---|---|---|---|
| TE-1 | `Verify.rules`, `underMerge`, `orderIndependent`, `stores`, `evolves`: each check on its own (P13/AE14, pulled before 0.1 freezes `./laws`) | M | additive | high | 1 |
| TE-2 | `budget: "small" \| "default" \| "thorough"` with overrides; the search group renamed from `commands` | S | yes (rename) | high | 2 |
| TE-3 | One `seed`; the report ends with the line that replays it | S | yes | high | 2 |
| TE-4 | `probeSetup` folded into `setup`'s result, or renamed for what it is for | S | yes | med | 2 |
| TE-5 | Guide and examples assert nothing after `Verify.model`; drop the `as Verify.VerifyFailed` casts; rename `ModelReport.report` | S | partly | high | 3 |
| TE-6 | `Story.when(command, input)` by value with typed input; `then` typed by `emits`; `refused` typed by `requires` | M | yes | high | 4 |
| TE-7 | `Story.given(command, input, { as })` as the default given | S | additive | med | 4 |
| TE-8 | `Conformance.suite({ … })`: one options object; `knownGaps` as free text, `BugId`/`TodoId` unexported | S | yes | high | 5 |
| TE-9 | `@causalog/testing/store` for what registers vitest suites; the root imports no vitest | M | yes | high | 6 |
| TE-10 | `differential` returns an Effect, or is named for its Promise | S | yes | high | 5 |
| TE-11 | Fixtures out of the root; `testActor` removed | S | yes | high | 7 |
| TE-12 | `./laws` reduced to a documented subset or renamed `./internal`; `Verify.Lock`/`Verify.Report` not re-exported | M | yes | med | 8 |
| TE-13 | `layerTest` exported by each store package; `Verify`'s `stores` takes them | S | additive | high | 9 |
| TE-14 | A guide page for `Story`, one for store authors, and a glossary of the report's section names | M | no | high | 10 |
| TE-15 | One naming rule for failures in this package (`…Failed` for a run, `…Violation`/`…Broken` as data inside it) | S | yes | low | 8 |

## Where the shipped API diverges from `target-api.md`

| `target-api.md` §7 | Shipped | Note |
|---|---|---|
| `import * as Verify from "@causalog/testing/Verify"` | `import { Verify } from "@causalog/testing"` | simpler; the target's line is stale |
| `Verify.model(Company, { commands: { depth, roots, staleness }, replicas: { count }, orders: { exhaustiveUpTo, sample }, walks, stores, lock })` | the same call; `roots`, `exhaustiveUpTo`, `sample` do not exist; `replicas` has `branch`, `schedules`, `steps`, `seed`; plus `setup`, `probeSetup`, `actor`, `inputs`, `queries`, `storeLaws`, `allow`, `require` | grew from 6 groups to 13 |
| `stores: [Memory.layerTest, Sqlite.layerTest, Kv.layerTest]` | `stores: [{ name, layer }]`; no `layerTest` anywhere | finding 9 |
| `lock: "./Company.lock.json"` | shipped, as written | matches |
| `Verify.orderIndependent`, `Verify.converges`, `Verify.contract`, `Verify.evolves` | not under `Verify`; see finding 1's table | AE14 |
| `Rule.always` / `Rule.stable` with `over`, `forEach`, `holds`, `underMerge` | shipped, as written; `Rule.sometimes` too | matches |
| "a command that can break a rule but pins no requirement … is reported at `Model.make`" (V06) | `Verify.model`'s unpinned-filter lint (`Rules.lint`), at test time; `Model.make`'s documented static checks do not list it | later than the sketch says; not confirmed by running |
| (not sketched) | `Story`, `runConformance`, `runDifferential`, the `./sync` entry | new |

## Not verified

- I did not run `Verify.model` or a story; every claim about messages at run time is from source. The compile
  errors quoted are from a scratch file checked with tsgo against the built packages, then deleted.
- Finding 6's claim that a Node script importing `Verify` loads vitest follows from the import graph and the
  bundled `dist/index.js` (one shared chunk); I did not run it with vitest uninstalled.
- The export count of `./laws` ("about 85") is a grep of `export const|function|class` per file, not the API
  report (which lists the eleven namespaces only).
- `./sync` (`SyncLaws`, `SyncReplicas`) was read at the level of its exports and `transport()` only.
- Whether Effect 4.2.1's `*Test` modules are the right model for `layerTest` is from their names in
  `effect/src` (`RpcTest`, `HttpApiTest`, `McpTest`), not from reading them.
