---
"@causalog/testing": minor
"@causalog/api": patch
"causalog": patch
---

Reactions in the command explorer (#232).

- **`reactions`** on `Verify.model` (and `Verify.rules`), `Rules.check`, `Explore.run`, `Explore.walk` and
  `Explore.replay`. A reaction runs as a step of its own after the event that sets it off: right after it, or after
  other commands, so a rule broken only when a reaction runs late is found. It counts as one step of the depth, and
  an event is given to a reaction at most twice in a sequence, as a second delivery would. A reaction's step carries
  `step.plan.reaction = { name, event: { id, tag } }`.
- **The same ids every time.** A reaction's command drafts with a seed derived from its trigger and its name, and
  the trigger's time, as under `Reaction.layer`; a command in the explorer drafts with a seed derived from its
  name, input and logical time, so a replay, a second run and a counterexample's story see the same ids.
- **Nothing skipped that matters through a reaction.** Once a command can set a reaction off, `Rules.check` skips
  no command as one no rule reads: a reaction's run is code.
- **Counterexamples name the reaction.** `Story.react(reaction, Story.ref("br1"))` is a reaction's step in a story;
  a counterexample's story prints it so, and its Mermaid DAG labels the step with the event that set it off and
  joins the reaction's events to it. `Verify.model` says under *Left out* that the check under merge runs no
  reactions.
- `@causalog/api`: the CLI's `verify` accepts the `reactions` key. `causalog`: `causalog/internal` exports
  `ReactionRun`, what the explorer runs a reaction's command with.
