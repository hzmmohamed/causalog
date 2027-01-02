---
title: Reactions
---

# Reactions

"When X happens, do Y" is a reaction. A loan becomes overdue, and a reminder is sent. A reaction has a name, the
events it is given (`on`), and a `run` that is given each of them as the store holds it. `Reaction.make` defines
one and `Reaction.layer` runs it for as long as the layer is open, over the store's `subscribe`, with a cursor it
saves after each event.

## What is exactly once, and what is not

The **events** a reaction appends are appended exactly once. The command its run starts takes its seed from the
event that set it off and the reaction's name (`HMAC-SHA256(key, eventId ‖ name)`), and an event the handler leaves
undated takes the trigger's `occurredAt`. So a second delivery of the same event, a retry, or a second replica
running the same reaction drafts the same events with the same ids, and the store holds them once. No outbox table
is needed: content addressing does it.

What the run does **outside the store** is at least once: an email, an HTTP call, a message on a queue. A run can
be given the same event twice (the process stopped after the email and before the cursor moved), so make such a
call idempotent on its side, with the trigger's id as its key, or record the act as an event first and send from
another reaction that reads it.

## A reaction

The registry declares the reminder's backlink to the overdue loan, and the command gives it. `oneFactPer:
"occurrence"` tags take a nonce from the seed, so two reminders for two overdue loans are two events, and a second
delivery of the same one is none:

```ts example
import { Effect, Layer, Schema as S } from "effect"
import { Commands, Model, Reaction, Registry } from "causalog"
import { Memory } from "causalog/memory"

const library = Registry.define({
	Lending: {
		LoanOverdue: { payload: { day: S.String }, oneFactPer: "occurrence" },
		ReminderSent: { payload: { note: S.String }, backlinks: { overdue: "LoanOverdue" }, oneFactPer: "occurrence" },
	},
})
const { Command, Filter, Id } = Model.kit(library)

const SendReminder = Command.make("SendReminder", {
	description: "Sends a reminder for an overdue loan.",
	offline: false,
	input: { overdue: Id.existing("LoanOverdue"), note: S.String },
	emits: ["ReminderSent"],
	handle: (input, chain) =>
		chain.add("reminder", { tag: "ReminderSent", payload: { note: input.note }, backlinks: { overdue: input.overdue } }),
})

export const RemindOverdue = Reaction.make("RemindOverdue", {
	on: Filter.tag("LoanOverdue"),
	run: (overdue) => Commands.run(SendReminder, { overdue: overdue.id, note: "Please bring the book back." }),
})

// The key: at least 32 random bytes, the same on every replica, kept as a secret (a new key makes every
// trigger's events new ones).
const key = crypto.getRandomValues(new Uint8Array(32))

export const Live = Reaction.layer([RemindOverdue], { key }).pipe(
	Layer.provide(Reaction.layerCursorMemory),
	Layer.provideMerge(Memory.layer(library))
)

export const status = Reaction.status(RemindOverdue).pipe(Effect.provide(Live))
```

A run acts as the system actor `reaction/<name>`, unless the layer's context gives it an actor.

## Where it starts, and where it stops

- **A new reaction starts with the next event.** The events the store already holds are not given to it, unless
  it is made with `from: "beginning"`. Once it has a cursor, it starts from there, whatever `from` says.
- **One event, one command.** The seed is one per command, so a run that starts a second command for one event
  stops there. Write a second reaction, or one command whose chain emits both events (all or nothing).
  `Commands.plan` then `Commands.runPlan` is one command: the plan drafts with the reaction's seed and time, and
  `runPlan` appends with them. Work the run forks is still the run.
- **A refusal is an answer.** A command its requirement refuses (the reminder was sent already) is logged, and the
  reaction goes on to the next event.
- **A store that cannot be reached is retried**, with a growing delay, and the reaction does not stop.
- **Any other failure stops the reaction at that event.** `Reaction.status` answers `Stopped`, with the event's id
  and tag and the error's message, and the reactions beside it go on. The cursor stays before that event, so the
  next start tries it again: fix the run and restart.

`Reaction.status` answers `Running`, `Standby` (another replica runs it) or `Stopped`.

A reaction whose run appends the events it reacts to sets itself off again, event after event. Nothing stops it:
give the emitted events another tag, or a filter that leaves them out.

## Checking it

`Verify.model(model, { setup, reactions: [RemindOverdue] })` runs the reactions in its search, each as a step of its
own after the event that sets it off, right after it and after other commands, so a rule broken only once a
reaction runs late is found, and the counterexample names the reaction and its event. See
[Verify](./verify#reactions).

## Over Postgres

The memory cursor lives as long as its process. `ReactionCursor.layer({ schema })` from
`@causalog/projection-postgres` keeps each reaction's cursor as a row of that schema's `projection_checkpoints`,
under the reaction's name, beside the projectors' rows. One replica runs each reaction, by the projectors' lease; the
others stand by, and one of them takes over from the cursor when it stops. In place of the memory cursor:

```text
Reaction.layer([RemindOverdue], { key }).pipe(
  Layer.provide(ReactionCursor.layer({ schema: "reactions" })),  // needs a SqlClient (PgClient.layer)
  Layer.provideMerge(Postgres.layer(library, { tableName: "library_events" }))
)
```

The cursor layer creates the schema's `projection_checkpoints` when it is not there yet. A reaction's row and lease
are named like a projector's, so give the reactions a schema of their own (as `"reactions"` above), or names no
projector of the schema has: a reaction named like a projector that was set up in its schema is refused, and
`Reaction.status` answers `Stopped`, with no event, saying so. A standby replica tries for
the lease every `pollInterval` (5 seconds by default), and `Reaction.status` answers `Standby` meanwhile.

A reaction needs a process that stays up: `subscribe` and the lease do. It does not run on a function host.
