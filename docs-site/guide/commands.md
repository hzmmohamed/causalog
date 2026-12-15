---
title: "3. Commands"
---

# 3. Commands

A command is what a client calls: it takes an input, checks its **requirements** against the store, and appends
events. Two kinds:

- **A record**: a fact decided elsewhere. Nothing is checked, so it is derived from its event.
- **A decision**: something the command decides, refused when a requirement does not hold.

`Model.kit(library)` gives the builders typed by the registry, once:

```ts
export const { Command, Requirement, Query, Filter, Id, refuse } = Model.kit(library)
```

## Records

<<< @/../examples/getting-started/src/commands.ts#records

## A requirement

A requirement is a condition on a **query's** answer. A query has parameters, **sources** (the events it reads,
computed from the parameters) and a **fold** of those events. This one reads a book's loans and the returns that
trace back to it, through the backlinks (`loan.book`: the return's loan, then that loan's book):

<<< @/../examples/getting-started/src/commands.ts#requirement

`refuse` names the error a refused command fails with; it stays a literal in the type, so a command's errors say
which requirements can refuse it.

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

## Running them

`Commands.run` runs a command against whatever store the program is given; here, the memory store. Its result
carries the ids it appended, by the names the handler gave them (`loan`), or by the tag in camel case for a record
(`bookAdded`):

<<< @/../examples/getting-started/test/commands.test.ts#run

The refusal is a typed failure: `BookAlreadyLoaned`, with the requirement's message. Nothing was appended.

Every command runs as an **actor**: who is acting and how they proved it. `Commands.run` requires one, so a
program that forgets it does not compile; there is no implicit anonymous. A server's request context builds it per
request; a job runs as `Actor.asSystem("name")`; a test provides `Actor.test()`, as above. The application's own
type (a courier's name, say) is the actor's `app` field: declare it with `Actor.Service<{ … }>()` and read it in a
handler with `yield*`. [Identity](./identity) covers the actor in full, and how an `Api` builds it from a
request's credential.

Next: [queries](./queries).
