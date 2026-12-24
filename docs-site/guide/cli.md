---
title: "Command line"
---

# Command line

`@causalog/api` ships a `causalog` command that talks to a served `Api` over its [HTTP surface](./serve): it
lists the commands and queries, runs a command, and runs or watches a query. It needs nothing but the `Api`'s URL.
`causalog inspect` reads a model module instead, on your machine: see [Inspecting a model](#inspecting-a-model).

```sh
npm install @causalog/api          # or run it once: npx @causalog/api --help
```

## Where the Api is

Every subcommand takes the URL from, in order:

| Source | Example |
|---|---|
| `--url <url>` | `causalog describe --url http://localhost:3000` |
| `--outputs <file>`: the `url` in a stack's outputs, read as JSON (the nearest `url` key, which must be the only one at its level) | `causalog describe --outputs outputs.json` with `{ "url": "https://…workers.dev" }` |
| the `CAUSALOG_URL` environment variable | `CAUSALOG_URL=http://localhost:3000 causalog describe` |

`--token <token>` (or `CAUSALOG_TOKEN`) is sent as `Authorization: Bearer <token>`, for an `Api` whose request
context reads it.

## Subcommands

```sh
causalog describe
#   Commands (causalog run <Command> --<field> <value> …, or --input '<json>')
#     LoanBook(book, member, day)
#         Lends a book to a member; refused while the book is on loan.
#   …
#   Queries (causalog query|watch <Query> --params '<json>')
#     LoansOfMember(member)
#         The loans a member took, with the book of each.
#   …

causalog run LoanBook --book bciq… --member bciq… --day 2026-12-14
#   { "ids": { "loan": "bciq…" }, "appended": ["bciq…"], "position": "…", … }
causalog run LoanBook --input '{"book":"bciq…","member":"bciq…","day":"2026-12-14"}'
#   the same request

causalog query LoansOfMember --params '{"member":"bciq…"}'
#   { "value": [{ "loan": "bciq…", "book": "bciq…" }], "frontier": "…" }

causalog watch LoansOfMember --params '{"member":"bciq…"}'
#   {"value":[],"frontier":"…"}
#   {"value":[{"loan":"bciq…","book":"bciq…"}],"frontier":"…"}
```

- `describe` reads `GET /openapi.json`: each exposed command and query, its input fields (`?` marks an optional
  one) and its `description`.
- `run` posts the command's input to `/commands/<Command>` and prints the answer as JSON. The input is a flag per
  input field, named as the field is written (`--book`, `--member`), or the whole input as JSON in `--input`
  (default `{}`), not both. The field flags are read from `GET /openapi.json`: a flag that names no field of the
  command fails (exit 1) and lists its fields. A field is sent as its schema types it: a number (`S.Number`,
  `S.Int`, optional or not) or a boolean field is parsed from its text (`--count 3`, `--open true`), an object or an
  array field is read as JSON (`--tags '["a","b"]'`), and any other field is sent as written; a value its type
  cannot read fails (exit 1) before anything is sent. A field that is a union with a string (`S.Union([S.Boolean,
  S.String])`) takes the text as written when it is not the other type. `null` sends null for a field the document
  writes with a null branch: an `S.NullOr` field, and an `S.optional` one too, which the Api may then refuse; leave
  an optional field out by leaving out its flag. Give a value that starts
  with `--` inline, `--title=--draft`: a field flag followed by another flag fails, as one given twice does. A
  field named `url`, `outputs`, `token`, `input`, `help` or `version` is the tool's own flag: give that command's
  input as `--input`.
- `query` posts `--params` (default `{}`) to `/queries/<Query>` and prints `{ value, frontier }`.
- `watch` reads `GET /queries/<Query>/watch` (Server-Sent Events) and prints each answer as it changes, one JSON
  value per line, until the server closes the stream or you stop it: pipe it into `jq` or a script.

## Inspecting a model

`causalog inspect <module>` imports a model module by path, in your project (no server, no URL): a module that
exports one `Model` (the default export, if it is one, else the one export that is). A TypeScript module needs
Node 22.18 or later, which strips the types.

```sh
causalog inspect src/library.ts LoansOf
#   MATCH (e:BookLoaned)-[:book]->(:BookAdded {id: $book})
#   RETURN count(e)

causalog inspect src/library.ts --footprints
#   LoanBook
#     pins     (BookLoaned, BookAdded) (BookReturned, BookAdded)
#     reads    BookLoaned BookReturned
#     emits    BookLoaned → registers under (BookLoaned, BookAdded)
#     probes   32/32 reached captureContext
#   …

causalog inspect src/library.ts --verify
#   %% OneOpenLoanPerBook (Checked): its shrunk counterexample
#   flowchart BT
#     subgraph given["given"]
#       ba1["ba1 · BookAdded"]
#   …
```

Each run prints one view:

- `inspect <module> <Query>` prints the query's sources as a GQL pattern (`Query.describe`).
- `inspect <module> <Query> --params '<json>'` also folds the query and prints the parameters, the answer (encoded
  as `causalog query` prints it: an `Option` as `null` or its value), its frontier and the events it folded there,
  one line each (id, tag, backlinks). `--params` goes only with a query: with `--footprints` or `--verify` it exits 1. It reads a store, so it runs from a
  program, not from the bin: `main(args, { store })`, where `store` is a Layer providing `EventStore` (see
  [In a program or a test](#in-a-program-or-a-test)). Without one it exits 1.
- `inspect <module> --footprints` prints the footprint report of the model's commands (`Footprint.report`).
- `inspect <module> --verify` runs `Verify.model` on the model and prints each broken rule's shrunk
  counterexample as a Mermaid flowchart (the DAG `Story.fromCounterexample` draws), exiting 1; or it says there is no
  counterexample and exits 0.

`--verify` needs `@causalog/testing` installed in your project (`npm install -D @causalog/testing`): `@causalog/api`
imports it only for `--verify`, and declares it an optional peer dependency, so it never installs it for you.
Without it, `inspect --verify` exits 1 with `inspect --verify needs @causalog/testing in your project: …`. If
`Verify.model` fails with no counterexample (a failing line that is not a broken rule), `inspect --verify` prints the
whole report and exits 1.

`inspect --verify` refuses a `verify` export with a key `Verify.model` does not take, at the top level, in one of
its groups (`search`, `replicas`, `walks`, `orders`, `storeLaws`, `allow`, `require`, `lock`) or in an entry of
`queries` or `inputs`: `Verify.model` would ignore it,
so it exits 1 and names each such key, before it runs anything. The keys `Verify.model` took before its budgets also
name their replacement: `commands` (use `search`; its `budget` is now `maxSequences`), `replicas.budget` (use
`replicas.maxBranches`) and a `seed` in a group (use the top-level `seed`). For example:

```text
inspect --verify: the module's `verify` export has keys Verify.model does not take: commands (use `search`; its `budget` is now `maxSequences`), walks.seed (use the top-level `seed`).
```

`Verify.model` runs with the options the module exports as `verify`, if it exports one; without it, Verify's
defaults (no setup, the `default` budget, seed 1). Export `verify` when the model needs a setup to reach its rules:

```ts example
// src/library.ts
import { Effect, Schema as S } from "effect"
import { Commands, Model, Registry } from "causalog"

const events = Registry.define({
  Catalog: {
    BookAdded: { payload: { title: S.String }, oneFactPer: ["title"] },
    MemberRegistered: { payload: { name: S.String }, oneFactPer: ["name"] },
  },
})

const { Command } = Model.kit(events)
const BookAdded = Command.record("BookAdded", { offline: true })
const MemberRegistered = Command.record("MemberRegistered", { offline: true })

// The module's one `Model`. (Annotated only so that a build emitting declarations can name its type.)
export const library: Model.Model<"Library", typeof events> = Model.make("Library", {
  events,
  commands: [BookAdded, MemberRegistered],
  queries: [],
  rules: [],
})

/** One book, two members: what every checked sequence starts from. */
const seedShelf = Effect.gen(function* () {
  yield* Commands.run(BookAdded, { title: "Seeing Like a State" })
  yield* Commands.run(MemberRegistered, { name: "Mary" })
  yield* Commands.run(MemberRegistered, { name: "Ali" })
}).pipe(Effect.orDie)

/** What `causalog inspect --verify` runs `Verify.model(library, verify)` with. */
export const verify = {
  setup: seedShelf,
  budget: "small",
  search: { depth: 3 },
  seed: 1,
}
```

## Exit codes

| Code | When |
|---|---|
| 0 | success |
| 2 | a refusal: a requirement of the command failed. Standard error has its tag, requirement and message: `refused: BookAlreadyLoaned (BookIsAvailable): This book is on loan.` |
| 1 | anything else: no URL, the server cannot be reached, an input that does not decode (`InputInvalid: …`), an unknown command, a storage failure; for `inspect --verify`, a counterexample |

## In a program or a test

`@causalog/api/cli` is the same tool as a module (`effect/cli` stays out of `@causalog/api` itself):
`main(args, { fetch, env, readFile, store })` runs it and answers the exit code, and `layerNode` is what it needs on
Node. Passing `fetch` from `Http.toWebHandler(api, storeLayer)` runs it against an `Api` in process, with no
network. `store` is the store `inspect --params` reads:

```ts example
import { Effect, Layer, Schema as S } from "effect"
import { Actor, Commands, EventStore, Model, Registry } from "causalog"
import { Memory } from "causalog/memory"
import { layerNode, main } from "@causalog/api/cli"

const events = Registry.define({
  Catalog: { BookAdded: { payload: { title: S.String }, oneFactPer: ["title"] } },
})
const BookAdded = Model.kit(events).Command.record("BookAdded", { offline: true })

/** Seeds a memory store, then inspects `LoansOf` over the history it holds; answers the exit code. */
export const inspected = Effect.gen(function* () {
  const book = (yield* Commands.run(BookAdded, { title: "Seeing Like a State" })).ids.bookAdded
  // The store the program runs on, seeded above, is the one `inspect --params` reads.
  const store = yield* EventStore
  return yield* main(["inspect", "src/library.ts", "LoansOf", "--params", JSON.stringify({ book })], {
    store: Layer.succeed(EventStore, store),
  }).pipe(Effect.provide(layerNode))
}).pipe(Actor.provide(Actor.test()), Effect.provide(Memory.layer(events)))
```
