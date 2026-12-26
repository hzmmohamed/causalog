---
"causalog": minor
"@causalog/testing": minor
"@causalog/alchemy": minor
"json-logic-effect": minor
"create-causalog": minor
"@causalog/projection": minor
"@causalog/projection-postgres": minor
"@causalog/projection-hosting": minor
---

The verdicts, the gate's findings, the testing package's laws, JSON Logic's errors and the projector's tags are named like events: the subject, then what happened (X-4). None of them travels on the sync wire, so protocol 10 keeps its version.

- `Deployment.GateFailed` is `Deployment.DeployRefused` (`@causalog/alchemy`'s `Causalog.gate` fails with it too), and its findings `DomainLintFinding` and `RegistrySkew` are `DomainLintUnaccepted` and `DevicesStranded`. The catalogue lists `DeployRefused` as an expected error.
- `@causalog/testing`: `VerifyFailed` is `ModelUnverified`, `StoryFailed` is `StoryDeviated` (its `step` still counts from 0), and the laws fail with `FilterUnpinned`, `StoreDifferedFromMemory`, `StoreLawViolated`, `UnderMergeContradicted` and `FoldOrderDependent` (were `UnpinnedFilter`, `DifferentialMismatch`, `StoreLawViolation`, `MergeContradiction` and `OrderDependence`).
- `json-logic-effect`: `JsonLogicError` is split into three schema classes, `JsonLogicOperatorUnsupported` (with `operator`), `JsonLogicRuleMalformed` and `JsonLogicFieldUndeclared` (with `path`), each with `message` and `rule`; `JsonLogicFailure` is their union. A fault of the package itself is a defect, not one of them. New: `matches(rule, data)`, an `Effect<boolean, JsonLogicFailure>`, and `matchesUnsafe(rule, data)`, which throws, for a hot path.
- The projector's tags: `ApplyFailed` → `ProjectorHandlerThrew`, `StepFailed` → `ProjectorStepRolledBack`, `DdlParseError` → `DdlUnparsable`, `DeclarationDriftError` → `DeclarationDrifted`, `DeclarationError` → `DeclarationUnreadable`, `EmitError` → `ProjectorRowRefused`, `ProjectorLeaseLostError` → `ProjectorLeaseLost`, `ProjectorPoisonError` → `ProjectorEventPoisoned`, `LookupError` → `LookupTableUndeclared` and `ReadFreshnessConfigError` → `UnitNotInteractive`. `UnitIncomplete` keeps its name.
- `create-causalog`'s template: its own refusal (a missing `DEPLOYED_MANIFEST`, an unreadable manifest) is `DeployUnconfigured`, so `DeployRefused` is the gate's alone.

**Migrating:** rename each tag where you catch it (`Effect.catchTag("GateFailed", …)` becomes `Effect.catchTag("DeployRefused", …)`). Code that caught `JsonLogicError` catches the three tags, or tests `_tag` against them:

```text
Effect.catchTags({ JsonLogicOperatorUnsupported: …, JsonLogicRuleMalformed: …, JsonLogicFieldUndeclared: … })
```
