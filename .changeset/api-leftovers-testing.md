---
"@causalog/testing": minor
---

`@causalog/testing` uses the core's words for a refusal (#555).

- `Explore.RequirementViolation` (`@causalog/testing/internal`; in `Explore`, `Story` and `Replicas` outcomes) is `{ _tag, requirement, message,
  subjectId? }`, as the core's refusal is: `errorTypeName` is now `_tag` (the name given to `refuse`) and
  `requirementName` is now `requirement`.
- `Story.Expected`'s refused case holds `names` (it was `errorTypeNames`); `.refused(...names)` is unchanged at the
  call site.
- `Conformance.suite`'s `knownGaps` check waits for every `describe`, skipped ones included: a gap naming a case of
  the suite's skipped export contract (a store without `syncInbox`) is refused as a case the store skips, not as a
  case that does not exist.
