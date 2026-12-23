---
title: "Stories"
---

# Stories

`Verify.model` searches every sequence of commands for one that breaks a rule. A **story** is one sequence, written
by hand: **given** some events, **when** a command runs, **then** these events are appended, or the command is
refused. `Story` (from `@causalog/testing`) plays it on a fresh memory store, and is strict: every `when` asserts
its outcome, and the model's rules must hold at the end.

```ts example
import { Schema as S } from "effect"
import { Model, Registry } from "causalog"
import { Story } from "@causalog/testing"

const library = Registry.define({
  Catalog: {
    BookAdded: { payload: { title: S.String }, oneFactPer: ["title"] },
    MemberRegistered: { payload: { name: S.String }, oneFactPer: ["name"] },
  },
  Lending: {
    BookLoaned: { payload: {}, backlinks: { book: "BookAdded", member: "MemberRegistered" }, oneFactPer: "occurrence" },
  },
})

const { Command, Requirement, Query, Filter, Id, refuse } = Model.kit(library)

/** A book's loans: what the requirement reads. */
const LoansOfBook = Query.make("LoansOfBook", {
  description: "How many times a book was lent.",
  params: { book: Id("BookAdded") },
  sources: ({ book }) => Filter.tag("BookLoaned").tracesTo(book, { via: "book" }),
  fold: (f) => f.count(),
  bound: { events: 1_000 },
})

const BookIsAvailable = Requirement.make("BookIsAvailable", {
  over: LoansOfBook,
  holds: (loans) => loans === 0,
  otherwise: refuse("BookAlreadyLoaned", "This book is on loan."),
})

const RegisterMember = Command.make("RegisterMember", {
  description: "Registers a member.",
  offline: true,
  input: { name: S.String },
  emits: ["MemberRegistered"],
  handle: (input, chain) => chain.add("member", { tag: "MemberRegistered", payload: { name: input.name }, backlinks: {} }),
})

const LoanBook = Command.make("LoanBook", {
  description: "Lends a book to a member; refused while the book is on loan.",
  offline: false,
  input: { book: Id.existing("BookAdded"), member: Id.existing("MemberRegistered") },
  requires: (input) => [BookIsAvailable.for({ book: input.book })],
  emits: ["BookLoaned"],
  handle: (input, chain) => chain.add("loan", { tag: "BookLoaned", payload: {}, backlinks: { book: input.book, member: input.member } }),
})

const Library = Model.make("Library", { events: library, commands: [RegisterMember, LoanBook], queries: [LoansOfBook], rules: [] })

/** A book on the shelf and Mary, a loan to her, and a second loan refused while the first is out. */
const lending = Story.make(Library)
  .given((chain) => chain.add("book", { tag: "BookAdded", payload: { title: "Seeing Like a State" }, backlinks: {} }))
  .given(Library.commands.RegisterMember, { name: "Mary" }, { as: "mary" })
  .when(Library.commands.LoanBook, { book: Story.ref("book"), member: Story.ref("mary") })
  .then({ loan: "BookLoaned" })
  .when(Library.commands.LoanBook, { book: Story.ref("book"), member: Story.ref("mary") })
  .refused("BookAlreadyLoaned")

const played = lending.run()
```

## Given

A story starts from what is given, at logical time 0, as `Verify.model`'s setup runs:

- **a chain**: `given((chain) => chain.add("book", …))`, each named node of it a ref (`Story.ref("book")`);
- **a command**: `given(Library.commands.RegisterMember, { name: "Mary" }, { as: "mary" })` runs a command of the
  model, and `as` names the event it appends. A command that appends several events takes a record from the names
  its chain gives them to refs: `{ as: { book: "shelved", member: "reader" } }`. A given that is refused stops the
  story. Every given runs at logical time 0, so two givens of the same command with the same input append one
  event, not two: the second appends nothing new. A story whose `as` would name that event a second time, under
  another name, stops and says so; give the second given a different input;
- **an effect**: `given(setup)` runs one on the store (a model's setup, say), and names nothing.

## When

`when(command, input)` takes the command itself, a command of the model, not its name. The command types the
input: a misspelt field does not compile, and wherever the input takes an id, `Story.ref(name)` stands for the id
of a named event. `{ stale: n }` decides the command against the store as it was `n` commands back, as a replica
that has not caught up would.

## Then, refused, conflict

Each `when` is followed by exactly one outcome, typed by its command:

- `then({ loan: "BookLoaned" })`: the events it appended, in chain order, by tags of the command's `emits`. A
  record names each for later inputs; a list (`then(["BookLoaned"])`) only gives the tags.
- `refused("BookAlreadyLoaned")`: the requirements it violated, by the errors they refuse with, among the
  command's refusals, in declaration order.
- `conflict()`: the optimistic lock refused its stale snapshot.

`run()` fails with `StoryFailed` on the first step whose outcome differs, on a `when` with nothing asserted, or on
a rule broken after the last step; the reason names the step and what it did instead.

## A counterexample is a story

Every counterexample of `Verify.model` is printed as a story, under its line of the report, with the commands by
value: `.when(Library.commands.LoanBook, { book: Story.ref("ba1"), member: Story.ref("mr1") })`. Pasted into a
test, with `Story` and the model in scope, it fails the same way, so the fix is checked by the story staying
green. See [Verify](./verify).
