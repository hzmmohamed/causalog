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
| `description` | no | a phrase; derived commands and the Api's documents use it |

The types check every backlink and key against the literal: a backlink to a tag that does not exist, or a key
naming a field the event does not have, does not compile. A backlink cycle is refused when `define` runs.

Event ids are content addresses: the hash of the tag, the payload, the time and the parents' ids (the
[id specification](/reference/spec-event-id)). An event cannot name a parent that is not in the store, so the DAG
itself guarantees that every return has a loan and every loan a book.

## Who did it: actor backlinks

An **act** ("this person opened the case") names its actor in a backlink, named for the role, and lists it in
`actor`:

```ts
CaseOpened: {
  payload: { title: S.String },
  backlinks: { openedBy: "AccountOpened" },
  actor: ["openedBy"],
  oneFactPer: "content",
},
```

A command never sets an actor backlink: the pipeline fills it from the running `Actor`'s principal, so a handler
writes `backlinks: {}` here, and `Command.record` leaves the key out of its input. The chain's type does not let a
handler set one; a handler that sets it anyway, or an actor without that principal (a system actor, say), dies with
`ActorBacklinkMismatch` before anything is appended. `Registry.actorBacklinks(registry)` lists them for a policy.

An **observation** ("this reading was taken") does not get one: it reaches its actor by path (a scan's shift
names the courier). `Registry.lint(registry)` warns about an actor backlink on a tag that reads as an observation.

## Who may author it: authoring classes

A tag a phone records and pushes to the hub says `authoring: "device"`. Every other tag is `"hub"` (the default):
grants, revocations and anything only the hub may decide. The hub refuses a `"hub"` tag in a device's chain with
`AuthoringClassRefused`, and an actor backlink that is not the signed-in caller with `AuthorMismatch`
([sync](/sync#admission-at-the-hub-0-2)).

## What never goes in it: secrets

An event is copied to every replica whose selection covers it and kept for ever, so treat a payload as public
within its cone and permanent. A password, a one-time code, a link or reset token, a key: none goes in an event.
The event holds a keyed digest, `Access.Digest`, and the secret stays in the credential store
([`authentication.md` §3.2](https://github.com/hzmmohamed/causalog/blob/main/docs/architecture/authentication.md#32-what-must-never-be-an-event)).

`Access.Secret` brands a live secret. `Registry.define` refuses a payload that holds an `Access.Secret` or an
Effect `S.Redacted`, at any depth, naming the event and the field (`link.key` when it is nested), and so does
`revisePayload`. `Deployment.manifest` refuses a query whose parameters hold one, naming the query and the
parameter.

A field typed as a plain string is not caught by the type, so the domain lint reads names:
`DomainLint.secretFields(registry)` reports each payload field named `token`, `password`, `secret`, `code` or
`otp` that is not an `Access.Digest`. Allow the ones review accepts, as `Tag.field`:

```ts example
import { Access, DomainLint, Registry } from "causalog"
import { Schema as S } from "effect"

const registry = Registry.define({
  Identity: {
    LinkIssued: { payload: { digest: Access.Digest }, oneFactPer: "occurrence" },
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

Next: [commands](./commands).
