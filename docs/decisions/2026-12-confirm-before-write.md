# Confirm-before-write: confirm appends exactly the approved plan

Decided by the owner on 2026-12-17 (DR-80), on PR #378's review (round 1, the finding on `Ai.ts:289`). It settles
what `Ai.confirm` appends when a person confirms an agent's proposal.

## The decision

**Confirm is bound to the approved plan.** `Ai.confirm(api, id)` appends exactly the events of the plan the
person approved, or nothing:

1. It runs the command again up to its append (decode, requirements, handler), as whoever confirms, through the
   `Api`'s request-context middleware, and compares the draft with the plan's events field for field (tag, name,
   encoded payload, backlinks, and a handler-set `occurredAt`). The events it appends are the plan's, with the
   plan's authoring: a confirm whose actor or store would draft anything else is refused.
2. It appends against `plan.at`, the position the plan read at: an event one of the plan's pinned reads matches,
   stored after the plan, refuses the append. It is never retried on a conflict.
3. A refusal is typed and appends nothing: `PlanChanged` with `reason: "events"` (the draft differs, e.g. the plan
   was made as another actor) or `reason: "moved"` (the store moved under the plan's reads, or the plan's position
   is not this store's), or the run's own refusal (`RequirementFailed`, `InvalidInput`).

The alternative, re-planning at confirm time (what the PR first did), was rejected: the person would approve one
set of events and get another.

## What follows (choices made under it, in PR #378)

- `CommandDefinition.runPlan(input, plan)` and `Commands.runPlan` are the core operation; `Api.planRunners`
  carries it with the middleware; `Ai.confirm` calls it.
- **Which failures use a proposal up.** A confirm takes the proposal from `Proposals` before it runs, so no two
  confirms run one plan. It is used up when it appends; when its append has started and then fails, whatever the
  failure (storage out of reach, a defect, an interrupt can all arrive after the append committed, and a second
  confirm would append the plan again, which "exactly the plan, or nothing" forbids); and when it never can
  append: `PlanChanged` `"moved"` and `RequirementFailed` (requirements never read the actor, so only a moved store
  makes one fail where the plan held). Only a failure known to come before the append puts it back, to be
  confirmed again until it expires: `PlanChanged` `"events"` (the right person may still confirm), a refused
  credential, an input that no longer decodes, storage out of reach or a defect while the run reads.
  `CommandDefinition.runPlan`'s `onAppend` option marks where the append starts; `Ai.confirm` uses it.
  (Amended on the PR's second review: the first version put the proposal back after any storage failure.)
- **A handler-set `occurredAt` is part of the plan** (`PlannedEvent.occurredAt`, ISO 8601), since it is stored and
  hashed into the event's id, and confirm compares it like the other fields: a re-run that sets another time is
  refused with `PlanChanged` `"events"`. Appending with the planned time instead was rejected: DR-80 refuses when
  "running again would produce different events", and a re-run that stamps the current time does. A command
  meant to be confirmed takes such a time in its input. An `occurredAt` the store sets at append is not the
  handler's and is not in the plan.
- The proposal no longer carries an input hash: it compared a record with a hash stored beside it, which guards
  nothing.

Described for users in [`docs-site/guide/serve.md`](../../docs-site/guide/serve.md) ("Agents: confirmation and a
catalogue") and in `Ai.confirm`'s and `CommandDefinition.runPlan`'s documentation.
