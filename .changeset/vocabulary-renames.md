---
"causalog": minor
"@causalog/postgres": minor
"@causalog/sqlite": minor
"@causalog/testing": minor
"@causalog/alchemy": patch
---

The public names follow the vocabulary (AE09, DR-70); no old spelling is kept (DR-15).

- **Path agreements.** A defined registry's `.addRules(tag, …)` is `.agree(tag, (path, same) => [same(path.a.x, path.b.x)])`; the option `commutes` is `agree`. The types are `PathAgreement` (was `CommutativityRule`), `TypedPathAgreement`, `AnyTypedPathAgreement` and `AgreeOption`; the error is `PathAgreementViolated` (was `CommutativityViolationError`; its catalogue entry renamed, still a defect, HTTP 500), and its message starts `Path agreement violated:`. In `causalog/internal`, `CommutativityReader` is `PathAgreementReader`. @causalog/testing's `describeUnionCommutativityContract` is `describeUnionPathAgreementContract`.
- **Requirements.** A requirement's description has `_tag: "Requirement"` (was `"Global"`).
- **Stores.** `InMemoryStoreLayer(registry, options?)` is `Memory.layer(…)` from `causalog/memory`; `PostgresStoreLayer`, `PostgresReaderLayer` and `PostgresWriterLayer` are `Postgres.layer`, `Postgres.readerLayer` and `Postgres.writerLayer` from @causalog/postgres; `SqliteStoreLayerWith` is `Sqlite.layer` from @causalog/sqlite. Their options are unchanged. @causalog/alchemy's Worker layer (`Cloudflare.postgres`) builds on `Postgres.layer`, with no change to its own API.
