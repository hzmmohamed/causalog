---
"@causalog/projection-hosting": minor
"@causalog/projection-postgres": minor
---

Filling projectors at deploy, warm queries kept by a drain, and a warm query's old tables.

- **`Backfill.run(projectors, { budget, onProgress })`** (`@causalog/projection-hosting`) runs each unit's setup and
  steps it to the store's head within one budget, as the DDL owner, calling `onProgress({ unit, checkpoint, head })`
  when it reaches a unit and after each step it commits. It takes declared projectors and the warm queries' units
  alike, and returns the drain's report (`Drain.DrainReport`). An interrupted run leaves what it committed and the
  next goes on from each checkpoint; two runs at once share the work. The first unit it cannot fill fails the run
  with `Drain.UnitIncomplete`, which now carries the unit's `checkpoint`, the `head`, and, when its setup failed,
  the failure as `cause`.
- **`Drain.run` and `Drain.runAll` take `onAdvance(unit, checkpoint)`**, called after each step a unit commits.
- **`Warm.projectors(model, { schema })`** (`@causalog/projection-postgres`) gives each `Materialize.alwaysWarm()`
  query's projector as a catch-up unit a drain steps, for a host that holds no lease. Its freshness is the policy's,
  as a tier (1 second or less `INTERACTIVE`, the default 5 seconds `NEAR`).
- **`Warm.layer` gives each warm projector its policy's freshness too**, so it and `Warm.projectors` record the same
  setup and either takes over the other's tables. A schema a layer set up before re-runs its setup once (no replay).
  On a shared feed, a warm projector is now scheduled by its tier (its priority, linger and batch cap) instead of
  the defaults, so its takes change size and timing after the upgrade.
- **`Warm.leftovers(model, { schema })`** lists the old generations of warm tables the model no longer keeps (a
  query whose fold, sources or policy's kind changed), each with its projector and its tables, and changes nothing.
  **`Warm.drop(leftover, { schema })`** drops one's tables, checkpoint, setup record and passed-event rows, without
  waiting on its lease; a second drop does nothing, and a declared projector's tables are never dropped.
