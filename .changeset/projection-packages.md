---
"causalog": minor
"@causalog/projection": minor
"@causalog/projection-postgres": minor
"@causalog/projection-postgraphile": minor
"@causalog/projection-hosting": minor
---

The projector leaves the core for four packages (T45b, DR-12, DR-31), each exporting namespaces only:

- `@causalog/projection`, the pure half, depending on `effect` and the core only: `Intent`, `Combine`, `ModelTable`
  (the reference applier), `Freshness`, `TieredSemaphore`, `BatchPermits`, `ReadRange`, `Ddl` (with `DdlParseError`)
  and `LeaseLost` (`ProjectorLeaseLostError`).
- `@causalog/projection-postgres`, the projector over Postgres: `Builder`, `Declaration`, `Lint`, `Parse`,
  `Catalog`, `Diff`, `Setup`, `Metadata`, `Runtime`, `CatchUp`, `Checkpoint`, `Feed`, `Consumer`, `Emit`,
  `SqlIntent`, `Lookup`, `ProjectionLocks`, `Undecodable`, `Rows`, and #354's `Tombstone` (the stored tombstones)
  and `Warm` (the warm tables); `QbTable`, `QbStatements` and `QbSqlite` under `./qb`; its test harness under
  `./testing`. effect-qb is an optional peer: the root loads it only when a projector declares an effect-qb table,
  so the root, and `@causalog/projection-hosting`, import and run without it.
- `@causalog/projection-postgraphile`: `SmartTags`.
- `@causalog/projection-hosting`: `Drain` and `ReadFreshness`.

`@causalog/projection-postgres`, `@causalog/projection-postgraphile` and `@causalog/projection-hosting` ship ESM only
(effect-qb, which `./qb` builds on, ships no CommonJS); `@causalog/projection` ships ESM and CommonJS.
The rows file `Rows.render` generates imports `Ewkt` from `@causalog/projection-postgres`.

The projector's error classes are public, under their current names: `ApplyFailed`, `StepFailed`,
`ProjectorPoisonError`, `ProjectorLeaseLostError`, `UnitIncomplete`, `DdlParseError`, `DeclarationDriftError`,
`DeclarationError`, `EmitError`, `LookupError` and `ReadFreshnessConfigError` (the error catalogue lists each).

`causalog` no longer names `effect-qb` as a peer. Its store kit (`causalog/internal`, not public API) gains what the
projection packages build on: `WarmFolds`, `retryTransient`, `isTransientError`, `retryConflicts`, `failureFields`,
`failureMessage`, `reducerKit`, `select`, `payloadFields`, `plainKind`, `isIdList` and `SequencedPrunableServices`.
