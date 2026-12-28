---
title: "2. Define events"
---

# 2. Define events

Every fact is an event. There are no aggregates and no stream per entity: an event links to the events it depends
on, its **backlinks**, so the store is a DAG. A book is the event that added it; a loan is an event whose parents
are a book and a member; a return's parent is the loan.

The events are declared once, in a registry: one literal grouped by **domain**.

<<< @/../examples/getting-started/src/events.ts

Per event:

| Field | Required | What |
|---|---|---|
| `payload` | yes | its fields, as Effect schemas (`{}` for none) |
| `oneFactPer` | yes | what makes two recordings one fact: a natural key of payload fields and backlinks (`["isbn"]`), `"content"`, `"content-per-run"` or `"occurrence"` |
| `backlinks` | no | its parents, by name: one tag, a union of tags, or `Registry.optional(…)`; default none (a root event) |
| `actor` | no | the backlinks that name who did it: `["openedBy"]` (filled from the actor's account), or by principal kind, `{ openedBy: "account", onBehalfOf: "person" }`; at most one per kind |
| `authoring` | no | who may author it: `"hub"` (the default; only the hub writes it) or `"device"` (a device may submit it to the hub) |
| `description` | no | a lower-case noun phrase with no full stop (`"a book's addition to the catalogue"`); `Command.record` builds its sentence from it ("Records a book's addition to the catalogue."), and the Api's documents show it; default: the tag |

The types check every backlink and key against the literal: a backlink to a tag that does not exist, or a key
naming a field the event does not have, does not compile. A backlink cycle is refused when `define` runs.

Event ids are content addresses: the hash of the tag, the payload, the time and the parents' ids (the
[id specification](/reference/spec-event-id)). An event cannot name a parent that is not in the store, so the DAG
itself guarantees that every return has a loan and every loan a book.

## Who did it: actor backlinks

An **act** ("this person opened the case") names its actor in a backlink, named for the role, and lists it in
`actor`:

```ts example
import { Registry } from "causalog"
import { Schema as S } from "effect"

export const cases = Registry.define({
  Accounts: {
    AccountOpened: { payload: { email: S.String }, oneFactPer: ["email"] },
  },
  Cases: {
    CaseOpened: {
      payload: { title: S.String },
      backlinks: { openedBy: "AccountOpened" },
      actor: ["openedBy"],
      oneFactPer: "content",
    },
  },
})
```

A command never sets an actor backlink: the pipeline fills it from the running `Actor`'s principal, so a handler
writes `backlinks: {}` here, and `Command.record` leaves the key out of its input. The chain's type does not let a
handler set one; a handler that sets it anyway, or an actor without that principal (a system actor, say), dies with
`ActorBacklinkMismatched` before anything is appended. `Registry.actorBacklinks(registry)` lists them for a policy.

An **observation** ("this reading was taken") does not get one: it reaches its actor by path (a scan's shift
names the courier). `Registry.lint(registry)` warns about an actor backlink on a tag that reads as an observation.

## Who may author it: authoring classes

A tag a phone records and pushes to the hub says `authoring: "device"`. Every other tag is `"hub"` (the default):
grants, revocations and anything only the hub may decide. The hub refuses a `"hub"` tag in a device's chain with
`AuthoringClassRefused`, and an actor backlink that is not the signed-in caller with `AuthorMismatched`
([sync](/sync#admission-at-the-hub-0-2)).

## What never goes in it: secrets

An event is copied to every replica whose selection covers it and kept for ever, so treat a payload as public
within its cone and permanent. A password, a one-time code, a link or reset token, a key: none goes in an event.
The event holds a keyed digest, `Actor.Digest`, and the secret stays in the credential store
([`authentication.md` §3.2](https://github.com/hzmmohamed/causalog/blob/main/docs/architecture/authentication.md#32-what-must-never-be-an-event)).

A live secret is an Effect `S.Redacted`. `Registry.define` refuses a payload that holds one, at any depth,
naming the event and the field (`link.key` when it is nested), and so does `revisePayload`. `Deployment.manifest`
refuses a query whose parameters hold one, naming the query and the parameter.

A field typed as a plain string is not caught by the type, so the domain lint reads names:
`DomainLint.secretFields(registry)` reports each payload field named `token`, `password`, `secret`, `code` or
`otp` that is not an `Actor.Digest`. Allow the ones review accepts, as `Tag.field`:

```ts example
import { Actor, DomainLint, Registry } from "causalog"
import { Schema as S } from "effect"

const registry = Registry.define({
  Identity: {
    LinkIssued: { payload: { digest: Actor.Digest }, oneFactPer: "occurrence" },
  },
  Places: {
    CountryAdded: { payload: { code: S.String }, oneFactPer: ["code"] },
  },
})

// A country's code is not a secret.
console.log(DomainLint.secretFields(registry, { allow: ["CountryAdded.code"] })) // []
```

## Its test

<<< @/../examples/getting-started/test/events.test.ts

## Changing an event

An event is stored for ever, so an event already stored is never edited in `Registry.define`: its definition stays
as it was stored, and each change is a method on the registry `define` returns. Each method returns a new
registry and leaves the one it was called on as it was:

- **`revisePayload(tag, { payload, upcast })`**: a new payload revision, its fields written as `define` writes
  them (`{ title: S.String, pages: S.Int }`). Events stored before decode through `upcast`, so every reader sees
  the new shape.
- **`addBacklink(tag, { key: target }, options)`**: a backlink added late, one a call, written as `define` writes
  it: a tag, a list of tags for a union, or `Registry.optional(…)`. With `{ requiredFrom: "now" }` it is required
  of events recorded from now on and absent on older ones (the tag's revision goes up by one). With `{ migrate }`
  old events get it at read time from `migrate`, which sees only the event's own past (`event.backlinks.<key>` is
  a backlink's id, and `event.follow.<key>` reads the event it names); it is required unless its target is
  `Registry.optional(…)`, when `migrate` answers an `Option`.
- **`agree(tag, (path, same) => [same(a, b)])`**: two backlink paths from the tag that must reach the same event,
  checked on every append.
- **`deprecate(tag, { reason, supersededBy })`**: no command may emit the tag any more; its events stay readable.

```ts example
import { Effect, Schema as S } from "effect"
import { Registry } from "causalog"

/** The events as they were first stored: this literal does not change. */
const stored = Registry.define({
  Catalog: {
    BookAdded: { payload: { title: S.String, isbn: S.String }, oneFactPer: ["isbn"] },
    MemberRegistered: { payload: { name: S.String }, oneFactPer: ["name"] },
  },
  Lending: {
    DeskOpened: { payload: { name: S.String }, oneFactPer: ["name"] },
    BookLoaned: {
      payload: { day: S.String },
      backlinks: { book: "BookAdded", member: "MemberRegistered" },
      oneFactPer: ["book", "member", "day"],
    },
    BookReturned: { payload: {}, backlinks: { loan: "BookLoaned" }, oneFactPer: ["loan"] },
  },
})

export const library = stored
  // Books now record their page count; a book added before has 0.
  .revisePayload("BookAdded", {
    payload: { title: S.String, isbn: S.String, pages: S.Int },
    upcast: (old) => ({ ...old, pages: 0 }),
  })
  // A loan names the desk that made it, from now on; older loans have no desk.
  .addBacklink("BookLoaned", { desk: "DeskOpened" }, { requiredFrom: "now" })
  // A return names its book too. Old returns get it from their loan, at read time.
  .addBacklink("BookReturned", { book: "BookAdded" }, {
    migrate: (returned) => returned.follow.loan.pipe(Effect.map((loan) => loan.backlinks.book)),
  })
  // A return's book is its loan's book.
  .agree("BookReturned", (path, same) => [same(path.book, path.loan.book)])
  // Members are no longer registered by name alone.
  .deprecate("MemberRegistered", { reason: "members now register with a card number" })

// Every change above is compatible: the new registry reads everything the old one wrote.
console.log(Registry.incompatibilities(stored, library)) // []
```

`Registry.incompatibilities(previous, next)` lists what a new registry would break for the events already stored:
removing a tag, lowering a revision, removing a backlink or one of its targets. Each side is a registry or its
description (`Registry.describe`), as a deploy keeps it. The deploy gate runs it against the registry last deployed ([deploying](./deploying)); [sync](./sync#evolving-the-registry-while-devices-lag)
covers a hub and its devices running different revisions for a while.

## Naming the registry's type

Every query, command and filter is typed by the registry, so a type error prints the whole literal before the
sentence that helps. Give the registry's type a name, and errors print `Library` instead:

```ts example
import { Schema as S } from "effect"
import { Registry } from "causalog"
import type { DefinedRegistry } from "causalog"

const definition = Registry.define({
  Catalog: {
    BookAdded: { payload: { title: S.String, isbn: S.String }, oneFactPer: ["isbn"] },
  },
})

type Events = typeof definition extends DefinedRegistry<infer E> ? E : never
interface LibraryEvents extends Events {}
export interface Library extends DefinedRegistry<LibraryEvents> {}
export const library: Library = definition
```

The kit, `tracesTo`'s path completion and every builder infer from `library` as before.

Next: [commands](./commands).
