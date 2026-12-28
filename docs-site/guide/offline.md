---
title: Offline answers
---

# Offline answers and request events

A phone answers from its own store, with or without a network. Two things follow for an app built on one: an answer
is **provisional** while the phone holds events the hub has not acknowledged, and an act that needs the hub's say
is recorded as a **request**, which the hub later decides. A refusal is then one more event in the same query, not
a rollback: nothing the screen showed is taken back, the request is still there, and the refusal sits beside it.

The running example is a courier asking for a day off from the phone. It uses its own small registry
(`src/offline.ts`) and the query and command atoms of `@causalog/atom` (`effect/reactivity`).

## A request tag and a decision tag

<<< @/../examples/getting-started/src/offline.ts#registry

The request is a fact the moment the courier asks: recording it decides nothing, so it is safe offline and can
never be stale. The decision is the hub's: `authoring: "hub"` means a device's submission holding a
`DayOffDecided` is refused, so no phone can grant itself a day off. The commands follow the same line:

<<< @/../examples/getting-started/src/offline.ts#commands

## One query for both

The phone's screen reads one query: the courier's requests and the decisions that trace back to them, through
the decision's `request` backlink. `statusOf` turns the list into a status per request; a request with no
decision yet is `"requested"`.

<<< @/../examples/getting-started/src/offline.ts#status

## The answer, provisional

`Atoms.local(runtime)` holds the atoms of the phone's store. Its `query` watches the query over that store (the
same atom for equal parameters); its value carries the answer with `position`, `pendingLocal` (events authored
here that the hub has not acknowledged) and `provisional` (`pendingLocal > 0`). Its `command` runs a command, and
the query atoms of the same runtime read after it, so the request shows at once:

<<< @/../examples/getting-started/test/offline.test.ts#atom

Show `provisional` as what it is (a "waiting for sync" mark, say), not as a spinner: the answer is the phone's
best one and is usable now. It stops being provisional once the hub has acknowledged the phone's events.

## The refusal, as an event

The hub decides with `DecideDayOff`, against its own copy, and sync brings the `DayOffDecided` event back to the
phone. The query atom answers again, from the same query:

<<< @/../examples/getting-started/test/offline.test.ts#rejection

Nothing is undone. The request stays in the history and in the answer; the status moves from `"requested"` to
`"refused"` because a new fact arrived. The app shows the reason and lets the courier ask again for another day.

## When the hub does not admit an event

Admission is a different refusal. A tag the device may not author is refused outright. Beyond that, the hub judges
each event by the author's write relation and standing, as of the device's last acknowledged sync, and an event
outside them is **quarantined**, never dropped: it
stays on the hub with its reason, out of every fold, until an authorized hub command accepts it or rejects it with
a rejection event that backlinks it. The phone marks it locally, counts it in its sync progress, and stops
offering it. A request tag exists so that ordinary refusals never come to this: the device records the ask, which
it may author, and the hub records the answer. The guide's [Sync](./sync#admission) page lists the checks in order; the design is in the
[threat model](https://github.com/hzmmohamed/causalog/blob/main/docs/architecture/threat-model.md#3-admission-the-device--hub-boundary)
(§3, admission and quarantine).
