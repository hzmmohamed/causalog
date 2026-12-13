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
| `description` | no | a phrase; derived commands and the Api's documents use it |

The types check every backlink and key against the literal: a backlink to a tag that does not exist, or a key
naming a field the event does not have, does not compile. A backlink cycle is refused when `define` runs.

Event ids are content addresses: the hash of the tag, the payload, the time and the parents' ids (the
[id specification](/reference/spec-event-id)). An event cannot name a parent that is not in the store, so the DAG
itself guarantees that every return has a loan and every loan a book.

## Its test

<<< @/../examples/getting-started/test/events.test.ts

Next: [commands](./commands).
