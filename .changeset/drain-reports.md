---
"causalog": patch
---

Declared projector steps classify a handler's failure as the tenure does (T15). One rule (`classifyFailure`) serves both: an event whose handler cannot read its payload (`PAYLOAD`) or a stored row it fetched (`READ`) is recorded in `projection_undecodable_events` and passed, and the checkpoint advances. A transient failure is retried. Any other failure poisons the tenure and fails the step. A drain over such an event used to report the unit `Failed`; now it catches up past it.

The drain reports what happened. `Failed` carries the steps, applied and skipped counts committed before the failure, on a defect too (a handler's `throw`); they used to be 0. A settle that finds the lock held, the row paused or the setup changed reports `Busy` (with the steps' counts), `Paused` or `SetupMismatch`, not `CaughtUp`. `Drain.Report` is the report as a schema whose JSON form is the outcomes by unit id, `before` as a checkpoint or `null`, and `elapsed` in milliseconds. `Drain.countsOfUnit` and `CatchUp.withFreshness` are removed; neither had a caller. All of this is internal: no published entry point exports the drain (DR-15).
