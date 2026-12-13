---
"causalog": minor
"@causalog/postgres": minor
"@causalog/kv": minor
"@causalog/sqlite": minor
"@causalog/testing": minor
---

Negating events are never deleted while their target is held (T50). Every store layer (`Memory.layer`, `Sqlite.layer`, `Postgres.layer`, `Kv.layer`) takes the new `RetentionOptions` (`causalog/store`): `localOnlyTags` as before, and `negatingTags`, the tags whose events negate another (a revocation, a return), checked against the registry at layer build (an unknown tag is a defect). `Prunable.deleteEvents` refuses to delete an event of a negating tag while an event it backlinks stays, with the new `DeletionRefusalReason` `NEGATES_HELD`; deleting it together with its targets goes ahead. The option is interim: in 0.4 it is derived from relation declarations (A03, A07). `@causalog/testing` gains `StoreLaws.pruning` (with `PruningStoreLayer`, `PruningOptions`, `PruningCoverage`): over a generated history, every deletion a store accepts leaves a check refusing everything it refused before; and the conformance suite's delete contract checks `NEGATES_HELD`.
