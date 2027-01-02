# causalog, for coding agents

This file ships with the `causalog` package (`node_modules/causalog/AGENTS.md`) and is the `AGENTS.md` of every
project `npm create causalog` makes. Read it before writing code that uses causalog.

causalog is entity-less event sourcing on [Effect](https://effect.website) 4. Every fact is an event; an event
names the events it depends on (its **backlinks**), so the store is a DAG of content-addressed events, not a
stream per entity. A **command** checks **requirements** (conditions on a query's answer) and appends events. A
**query** is sources (the events it reads) and a fold. A **model** gathers them with the **rules** the domain
must keep, and `Verify.model` checks the rules, on one store and across offline replicas that merge.

**Effect 4, not Effect 3.** causalog is written against Effect 4.2. Effect 4's API differs from Effect 3's, which
is most of what a model has seen: read `node_modules/effect/AGENTS.md` before writing Effect code. Schemas are
`import { Schema as S } from "effect"`, not `@effect/schema`.

## Where things are

| Import | What it is for |
|---|---|
| `causalog` | the model (`Registry`, `Model` and its kit), running it (`Commands`, `Queries`), reactions and schedules (`Reaction`), the `Actor`, the `EventStore` service |
| `causalog/memory` | the memory store, `Memory.layer(registry)`: tests, and a program on one machine |
| `causalog/store` | what a user of a store needs: the reader and writer services, positions, filters as data, `DraftEventChain`, `Export` and `Import`, the store errors; an application rarely needs it |
| `causalog/store/authoring` | the store author's kit: what only a store or sync author calls (`projectLayer`, `readerOf`, hashing, the reference matcher, the alias table, pending chains, `withAncestors`) |
| `@causalog/testing` | `Verify.model`, the store laws, `Story` |
| `@causalog/api` | `Api.make`: the exposed commands and queries over HTTP (OpenAPI), RPC and MCP |
| `@causalog/postgres`, `@causalog/sqlite`, `@causalog/kv` | the other stores, each `….layer(registry, options)` |
| `@causalog/sync` | sync between devices and a hub |

In a project `npm create causalog` made, the files follow the guide's steps:

| File | What it holds |
|---|---|
| `src/events.ts` | the events (`Registry.define`). Change events here first |
| `src/commands.ts` | the kit (`Model.kit`), the queries the requirements read, the requirements, the commands |
| `src/queries.ts` | the other queries |
| `src/model.ts` | the model (`Model.make`), its rule, and the setup `Verify.model` starts from |
| `src/api.ts` | what is exposed (`Api.make`) |
| `test/*.test.ts` | one test per step, on the memory store |

## A complete model

```ts example
import { Effect, Schema as S } from "effect"
import { Actor, Commands, Model, Queries, Registry } from "causalog"
import { Memory } from "causalog/memory"

// The events, one literal grouped by domain. A backlink names a parent event by tag.
export const library = Registry.define({
	Catalog: {
		BookAdded: { payload: { title: S.String, isbn: S.String }, oneFactPer: ["isbn"], description: "a book's addition" },
		MemberRegistered: { payload: { name: S.String }, oneFactPer: ["name"], description: "a member's registration" },
	},
	Lending: {
		BookLoaned: {
			payload: { day: S.String },
			backlinks: { book: "BookAdded", member: "MemberRegistered" },
			oneFactPer: ["book", "member", "day"],
		},
	},
})

// Definitions come from the kit, typed by the registry once.
const { Command, Requirement, Rule, Query, Filter, Id, refuse } = Model.kit(library)

export const BookId = Id("BookAdded")
export type BookId = typeof BookId.Type

export const LoansOfBook = Query.make("LoansOfBook", {
	description: "A book's loans.",
	params: { book: BookId },
	sources: ({ book }) => Filter.tag("BookLoaned").tracesTo(book, { via: "book" }),
	fold: (f) => f.count(),
	bound: { events: 1_000 },
})

export const BookIsAvailable = Requirement.make("BookIsAvailable", {
	over: LoansOfBook,
	holds: (loans) => loans === 0,
	otherwise: refuse("BookAlreadyLoaned", "This book is on loan."),
})

export const BookAdded = Command.record("BookAdded", { offline: true })
export const MemberRegistered = Command.record("MemberRegistered", { offline: true })
export const LoanBook = Command.make("LoanBook", {
	description: "Lends a book to a member; refused while it is on loan.",
	offline: false,
	input: { book: Id.existing("BookAdded"), member: Id.existing("MemberRegistered"), day: S.String },
	requires: (input) => [BookIsAvailable.for({ book: input.book })],
	emits: ["BookLoaned"],
	handle: (input, chain) =>
		chain.add("loan", { tag: "BookLoaned", payload: { day: input.day }, backlinks: { book: input.book, member: input.member } }),
})

export const OneLoanPerBook = Rule.always("OneLoanPerBook", {
	over: LoansOfBook,
	forEach: "BookAdded",
	holds: (loans) => loans <= 1,
	underMerge: "needsCoordination",
})

export const Library = Model.make("Library", {
	events: library,
	commands: [BookAdded, MemberRegistered, LoanBook],
	queries: [LoansOfBook],
	rules: [OneLoanPerBook],
})

// Running it: a store layer, and an actor for the commands.
export const program = Effect.gen(function* () {
	const book = (yield* Commands.run(BookAdded, { title: "Seeing Like a State", isbn: "978-0300078152" })).ids.bookAdded
	const mary = (yield* Commands.run(MemberRegistered, { name: "Mary" })).ids.memberRegistered
	const loaned = yield* Commands.run(LoanBook, { book, member: mary, day: "2026-12-14" })
	const refused = yield* Effect.result(Commands.run(LoanBook, { book, member: mary, day: "2026-12-15" }))
	const loans = yield* Queries.run(LoansOfBook, { book }, { after: loaned })
	return { loans: loans.value, refused }
}).pipe(Actor.provide(Actor.test()), Effect.provide(Memory.layer(library)))
```

`Verify.model(Library, { setup, budget: Verify.budget.small, seed: 1 })` (from `@causalog/testing`) checks
`OneLoanPerBook` after every sequence of commands from `setup`, and fails with a report naming the rule and the
counterexample when it breaks. A test awaits it and needs no assertion after it: it fails when anything fails. The
budget is `Verify.budget.small`, `.default` or `.thorough`, with a group overridden as `search: { depth: 4 }`
(the search is `search`, not `commands`); `seed` is the only seed. A failing report ends with
`replay: seed 1, budget small`: rerun with those two to get the same counterexample. Each part runs alone too:
`Verify.rules`, `Verify.underMerge`, `Verify.orderIndependent`, and `Verify.stores(Library, [Memory.layerTest])`
for the store laws on a store package's `layerTest` (`Sqlite.layerTest`, `Kv.layerTest`,
`Postgres.layerTest({ tableName })`).

## Rules of the API, and the mistakes they prevent

Each rule is a trap the library's own API review found, with the right call.

1. **Definitions come from the kit.** `const { Command, Query, Requirement, Rule, Filter, Id, refuse } = Model.kit(events)`.
   `causalog` exports none of them as a value, only their types (`Rule.AnyRule`, `Filter.TagFilter`,
   `Requirement.Bound`, `Command.Make`, the `Query` type), so `import { Rule } from "causalog"` compiles and
   `Rule.always` then fails. A command's types are read from the command: `Commands.InputOf<typeof LoanBook>`,
   `Commands.SuccessOf` and `Commands.FailureOf`.
2. **One literal for the registry.** `Registry.define({ Domain: { Tag: { … } } })`. There is no `.add`, no
   `.seal()`, no `Domain.make`, no `withInput`; those are older shapes.
3. **A backlink is `backlinks` everywhere**: declared and written as `backlinks`, read on a stored event as
   `event.backlinks.book`, and selected in a fold as `"backlinks.member"`. In `addBacklink`'s `migrate`, `backlinks`
   holds the ids and `follow` reads the event a key names: `returned.follow.loan.pipe(Effect.map((loan) =>
   loan.backlinks.book))`.
4. **Several tags in one filter:** `Filter.tag("BookLoaned", "BookReturned")`, the tags as arguments (never an
   array), then `.tracesTo(id, { via })`. Narrow by payload with `.where({ title: "Metis" })` or a comparison
   (`.where({ weight: { gt: 20 } })`), by time with `.within({ from, to })`; a query's answer says where it read up
   to as `answer.position`.
5. **Name an id through the kit:** `const BookId = Id("BookAdded")` and `type BookId = typeof BookId.Type`. Never
   write `EventId<"BookAdded">` by hand (a typo in it compiles) and never cast a string to an id: ids come
   from a command's result (`.ids.<name>`), or from text with `BookId.parse(text)` (an `Effect` that fails with
   `InputInvalid`; `BookId.parseSync(text)` throws it). Both check the id's form, not the store.
6. **`Commands.run(command, input)` takes the decoded input** (each id typed by its tag, as a result's `.ids` hold
   it), as `Commands.plan` and `runPlan` do, and needs a store layer (`Memory.layer(events)`) and an actor
   (`Actor.provide(Actor.test())` in a test, `Actor.asSystem("job")` in a job). It still checks the input when it runs:
   one that does not decode (an id of another tag, a missing field) fails with `InputInvalid`, whose `path` is the
   field and whose message names the command and what the field should be. `Queries.run(query, params)` takes
   decoded parameters, checks them the same way, and needs only the store.
7. **A refusal is an error tagged by the name given to `refuse(…)`**, here `"BookAlreadyLoaned"`: catch it by that
   name (`Effect.catchTag("BookAlreadyLoaned", …)`), in process and over a client alike. Its `requirement` names the
   requirement and `message` says why; `others` lists every other requirement that refused the same run. `detail:
   (answer, params) => …` gives the message, or `new Requirement.Refused({ name })` names one of `or: [refuse(…)]`. A
   conflict that outlives the command's retries is `AppendConflicted`: run the command again.
8. **Use the typed store:** `yield* EventStore.for(events)`, not `yield* EventStore`, when code reads the store.
9. **Every command says `offline: true | false`.** `false` when two replicas deciding alone could break a rule;
   `Verify.model` finds the merge that breaks it.
10. **`oneFactPer` is required**: a natural key of payload fields and backlinks (`["isbn"]`), or `"content"`,
    `"content-per-run"`, `"occurrence"`. A `description` is a lower-case noun phrase without a full stop
    (`"a book's addition"`): `Command.record` builds its sentence from it.
11. **An event is public and permanent.** No password, token or key in a payload: store an `Actor.Digest`.
12. **Changing a stored event** goes through the registry's evolution methods (`revisePayload`, `addBacklink`,
    `deprecate`, `agree`), never by editing the tag's definition in place.
13. **A reaction runs one command per event.** `Reaction.make(name, { on, run })`, run by `Reaction.layer([...],
    { key })` with a cursor (`Reaction.layerCursorMemory`, or `ReactionCursor.layer({ schema })` from
    `@causalog/projection-postgres`). The key is at least 32 random bytes, the same on every replica. Its command's
    events take the trigger's time and a seed derived from it, so they are stored once however often the event is
    delivered; an email or an HTTP call in the run is at least once. A run that starts a second command stops: write
    a second reaction, or one command that emits both events. Never rename a reaction: its name is its cursor's.
14. **Work on a schedule is a reaction to a time bucket.** `Reaction.schedule("DayStarted", { events, every: "1 day" })`
    (or a `Cron` with a time zone), run by `Reaction.layerSchedules([...])` on every replica, appends one event per period: its tag
    declares `payload: { bucket: S.String }`, no required backlink, and `oneFactPer: ["bucket"]`, or the call throws.
    Missed periods are recorded oldest first after a stop (`missed: "latest"` records only the current one). React to
    the tag with `Reaction.make`; never write a timer loop that appends events.

## Check your work

```sh
npm test               # every test; Verify.model prints the commands that break a rule
npm run typecheck
```

## Reference

- The guide: <https://hzmmohamed.github.io/causalog/guide/>; for agents, <https://hzmmohamed.github.io/causalog/llms.txt>
  (each page is also served as Markdown: append `.md` to its URL).
- Every error, its kind and what to do: <https://hzmmohamed.github.io/causalog/reference/errors>.
- The types and their comments: `node_modules/causalog/dist/*.d.ts`.
