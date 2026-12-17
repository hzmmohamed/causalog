# Confirm-before-write: confirm appends exactly the approved plan

Decided by the owner on 2026-12-17 (DR-80), on PR #378's review (round 1, the finding on `Ai.ts:289`). It settles
what `Ai.confirm` appends when a person confirms an agent's proposal.

## The decision

**Confirm is bound to the approved plan.** `Ai.confirm(api, id)` appends exactly the events of the plan the
person approved, or nothing:

1. It runs the command again up to its append (decode, requirements, handler), as whoever confirms, through the
   `Api`'s request-context middleware, and compares the draft with the plan's events field for field (tag, name,
   encoded payload, backlinks). The events it appends are the plan's, with the plan's authoring: a confirm whose
   actor or store would draft anything else is refused.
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
  confirms run one plan. It is used up when it appends, and when it never can: `PlanChanged` `"moved"` and
  `RequirementFailed` (requirements never read the actor, so only a moved store makes one fail where the plan
  held). After any other failure (`PlanChanged` `"events"`: the right person may still confirm; a refused
  credential; storage out of reach; a defect) it is put back and can be confirmed again until it expires.
- The proposal no longer carries an input hash: it compared a record with a hash stored beside it, which guards
  nothing.

Described for users in [`docs-site/guide/serve.md`](../../docs-site/guide/serve.md) ("Agents: confirmation and a
catalogue") and in `Ai.confirm`'s and `CommandDefinition.runPlan`'s documentation.
