---
title: "3. Commands"
---

# 3. Commands

A command is what a client calls: it takes an input, checks its **requirements** against the store, and appends
events. Two kinds:

- **A record**: a fact decided elsewhere. Nothing is checked, so it is derived from its event.
- **A decision**: something the command decides, refused when a requirement does not hold.

`Model.kit(library)` gives the builders typed by the registry, once:

<<< @/../examples/getting-started/src/commands.ts#kit

## Records

<<< @/../examples/getting-started/src/commands.ts#records

## A requirement

A requirement is a condition on a **query's** answer. A query has parameters, **sources** (the events it reads,
computed from the parameters) and a **fold** of those events. This one reads a book's loans and the returns that
trace back to it, through the backlinks (`loan.book`: the return's loan, then that loan's book):

<<< @/../examples/getting-started/src/commands.ts#requirement

`refuse` names the error a refused command fails with: the refusal is tagged by that name, so a caller catches it
with `Effect.catchTag("BookAlreadyLoaned", …)`, in process and over a client alike. The name stays a literal in the
type, so a command's errors say which requirements can refuse it. `holds` takes the answer, then the parameters,
and so does the optional `detail`, which answers the refusal's message, or a `new Requirement.Refused({ name })` naming
one of the further refusals `or: [refuse(…)]` lists, for a requirement that checks several rules over one read.

## Decisions

<<< @/../examples/getting-started/src/commands.ts#command

Each command says whether it may run **offline** (decided on a replica without a network, merged later) or only
online. `LoanBook` is online: two desks deciding offline could each lend the same copy. Step 5 checks that this
choice is right.

### Reading what a requirement saw

`handle` gets, besides the input and the chain, `{ answers }`: the answer each requirement was checked against, by
the requirement's name and typed by its query. It is the value `holds` received, from the same snapshot, so a
handler backlinks the fact a requirement saw instead of reading the events again. Returning a book by the book,
the loan to close is the one `BookIsOnLoan` found open:

<<< @/../examples/getting-started/src/commands.ts#answers

A name `requires` does not list does not compile, and neither does a requirement listed twice (its answer would be
ambiguous).

## A command that appends two events

A handler's chain can hold several events, appended together or not at all. A later event backlinks an earlier
one by its name, through `ctx.refs` (the `add` callback's argument): the event has no id until the chain is
appended, so the chain links them. Each named event's id is in the result's `ids`.

A chain can also be built apart (`DraftEventChain.make(registry)`, from `causalog/store`) and **composed**: a
chain whose backlink is an input slot (`ctx.input(name, tag)`) is filled by another chain's event of that tag,
`first.compose(second, { slot: "name" })`: the mapping names, for each of `second`'s slots, the event of
`first` that fills it.

```ts example
import { Effect, Schema as S } from "effect"
import { Actor, Commands, Model, Registry } from "causalog"
import { Memory } from "causalog/memory"
import { DraftEventChain } from "causalog/store"

const library = Registry.define({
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
  },
})

const { Command, Id } = Model.kit(library)

/** Two events in one chain: the loan backlinks the member registered just before it. */
export const JoinAndBorrow = Command.make("JoinAndBorrow", {
  description: "Registers a member and lends them a book, in one append.",
  offline: true,
  input: { name: S.String, book: Id.existing("BookAdded"), day: S.String },
  emits: ["MemberRegistered", "BookLoaned"],
  handle: (input, chain) =>
    chain
      .add("member", { tag: "MemberRegistered", payload: { name: input.name }, backlinks: {} })
      .add("loan", (ctx) => ({
        tag: "BookLoaned",
        payload: { day: input.day },
        backlinks: { book: input.book, member: ctx.refs.member },
      })),
})

const BookId = Id("BookAdded")

/** A loan to whichever member fills the `member` slot. */
const lendTo = (book: typeof BookId.Type, day: string) =>
  DraftEventChain.make(library).add("loan", (ctx) => ({
    tag: "BookLoaned",
    payload: { day },
    backlinks: { book, member: ctx.input("member", "MemberRegistered") },
  }))

/** The same two events, composed: the registration fills the loan's slot. */
export const JoinAndBorrowComposed = Command.make("JoinAndBorrowComposed", {
  description: "Registers a member and lends them a book, from two chains.",
  offline: true,
  input: { name: S.String, book: Id.existing("BookAdded"), day: S.String },
  emits: ["MemberRegistered", "BookLoaned"],
  handle: (input, chain) =>
    chain
      .add("member", { tag: "MemberRegistered", payload: { name: input.name }, backlinks: {} })
      .compose(lendTo(input.book, input.day), { member: "member" }),
})

export const program = Effect.gen(function* () {
  const book = (yield* Commands.run(Command.record("BookAdded", { offline: true }), { title: "Seeing Like a State" })).ids.bookAdded
  const { member, loan } = (yield* Commands.run(JoinAndBorrow, { name: "Mary", book, day: "2026-12-14" })).ids
  return { member, loan }
}).pipe(Actor.provide(Actor.test()), Effect.provide(Memory.layer(library)))
```

## Running them

`Commands.run` runs a command against whatever store the program is given; here, the memory store. Its result
carries the ids it appended, by the names the handler gave them (`loan`), or by the tag in camel case for a record
(`bookAdded`):

<<< @/../examples/getting-started/test/commands.test.ts#run

The refusal is a typed failure: `BookAlreadyLoaned`, with the requirement's name (`requirement`) and message.
Nothing was appended. A caller recovers it by that name, `Effect.catchTag("BookAlreadyLoaned", …)`, and the
compiler checks the name is one the command can refuse with:

<<< @/../examples/getting-started/test/commands.test.ts#catch
 When several requirements refuse one run, the first in `requires`' order gives the tag, and
`others` lists the rest. A command whose reads changed before its append (another append landed an event its
requirements read) fails with `AppendConflicted`, whose message names the reads and says to run the command again;
`retryOnConflict: n` re-runs it that many times first.

`Commands.run` takes the command's decoded input: each id typed by its tag, as a result's `ids` hold it, so a
member's id where a book's is expected does not compile. It still checks the input when it runs, as a server does
with a client's: an input that does not decode (an id that names no event of its tag, a missing field) fails with
`InputInvalid`, whose `path` is the field and whose message names the command and what the field should be.
[Refusals and errors](./errors) lists every error a command, a query or a store can fail with, by what the caller
does about it.

Every command runs as an **actor**: who is acting and how they proved it. `Commands.run` requires one, so a
program that forgets it does not compile; there is no implicit anonymous. A server's request context builds it per
request; a job runs as `Actor.asSystem("name")`; a test provides `Actor.test()`, as above. The application's own
value (a courier's name, say) is the actor's `app` field: declare it as a class,
`class Courier extends Actor.Service<Courier>()("Courier", { app: S.Struct({ name: S.String }) }) {}`, and read it
in a handler with `yield* Courier.app` (an `Option`: `None` for an anonymous or system actor). [Identity](./identity) covers the actor in full, and how an `Api` builds it from a
request's credential.

Next: [queries](./queries).
