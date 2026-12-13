---
"causalog": minor
"@causalog/postgres": patch
"@causalog/testing": minor
---

Every store keeps what it cannot decode (EV02, first half; `docs/architecture/evolution.md` §2 rule 2). A replicated event of a tag the registry does not declare, or whose recorded `rev` is newer than the registry knows, is no longer refused: `insertReplicatedEvent` re-hashes it, checks its canonical form and that its parents are held, and stores it encoded. Reads of known tags skip it, a read naming its tag reports it once to `onUndecodable` (`UNKNOWN_TAG`, `NEWER_REVISION`), `getById` dies with `StoredPayloadUndecodable`, and `SyncServer` serves it as stored (`FetchEvent`, `FetchByFilter`) and accepts a pushed chain naming it as a parent. A known event may backlink a parent of an unknown tag. Once the registry learns the tag, the same data decodes. `UnregisteredEventTag` is removed (from `causalog/store`, `ReplicatedEventRefused` and the error catalogue). Postgres: a filter naming an undeclared tag no longer crashes the filter compiler. `@causalog/testing`: `runConformance` takes an optional `reopen` (`ConformanceReopenFactory`), one backing opened under several registries; the conformance suite gains the unknown-tag cases; `StoreLaws.evolution` also checks a store without one of the history's tags (`EvolutionCoverage.unknownKept`).
