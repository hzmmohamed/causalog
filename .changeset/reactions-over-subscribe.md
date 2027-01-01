---
"causalog": minor
"@causalog/projection-postgres": minor
"create-causalog": patch
---

Reactions: "when X happens, do Y", with their events appended exactly once.

- **`Reaction.make(name, { on, run, from? })`** defines a reaction: `run` is given each event `on` matches, in the
  store's order. A new reaction starts with the next event; `from: "beginning"` gives it the events already held.
- **`Reaction.layer(reactions, { key })`** runs them for as long as the layer is open, over `subscribe`, with a
  cursor saved after each event. `key` is at least 32 random bytes, the same on every replica: a missing or shorter
  key fails the layer. A command a run starts takes its seed from `HMAC-SHA256(key, triggerId ‖ name)` and the
  trigger's `occurredAt` for an event its handler leaves undated, so a second delivery, a retry or a second replica
  stores nothing new. A run starts one command per event (a second one stops the reaction); `Commands.plan` drafts
  with the reaction's seed and time, and `Commands.runPlan` appends with them and is the run's command. A run acts as
  the system actor `reaction/<name>` unless the context gives an actor.
- **A refusal is an answer**: it is logged and the reaction goes on. A store that cannot be reached is retried with
  a growing delay. Any other failure stops that reaction at that event, and the next start tries it again.
- **`Reaction.status(reaction)`** answers `Running`, `Standby` or `Stopped` (with the event's id and tag and the
  message). **`Reaction.Cursor`** is the cursor's service; **`Reaction.layerCursorMemory`** keeps it in memory.

`@causalog/projection-postgres`: **`ReactionCursor.layer({ schema, pollInterval? })`** keeps each reaction's cursor
as a row of the schema's `projection_checkpoints` under the reaction's name, and runs each reaction on one replica
at a time, by the projectors' lease; the others stand by and take over from the cursor. A reaction named like a
projector set up in that schema is refused.

`create-causalog`: the template's `AGENTS.md` (the core's) gains the reactions rule.
