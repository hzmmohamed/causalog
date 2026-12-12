---
"graph-eventstore": minor
"graph-eventstore-postgres": minor
"graph-eventstore-sqlite": minor
"graph-eventstore-testing": minor
"graph-eventstore-alchemy": patch
---

The public names follow the vocabulary (AE09, DR-70); no old spelling is kept (DR-15).

- **Path agreements.** A defined registry's `.addRules(tag, …)` is `.agree(tag, (path, same) => [same(path.a.x, path.b.x)])`; the option `commutes` is `agree`. The types are `PathAgreement` (was `CommutativityRule`), `TypedPathAgreement`, `AnyTypedPathAgreement` and `AgreeOption`; the error is `PathAgreementViolated` (was `CommutativityViolationError`; its catalogue entry renamed, still a defect, HTTP 500), and its message starts `Path agreement violated:`. In `graph-eventstore/internal`, `CommutativityReader` is `PathAgreementReader`. graph-eventstore-testing's `describeUnionCommutativityContract` is `describeUnionPathAgreementContract`.
- **Requirements.** A requirement's description has `_tag: "Requirement"` (was `"Global"`).
- **Stores.** `InMemoryStoreLayer(registry, options?)` is `Memory.layer(…)` from `graph-eventstore/memory`; `PostgresStoreLayer`, `PostgresReaderLayer` and `PostgresWriterLayer` are `Postgres.layer`, `Postgres.readerLayer` and `Postgres.writerLayer` from graph-eventstore-postgres; `SqliteStoreLayerWith` is `Sqlite.layer` from graph-eventstore-sqlite. Their options are unchanged. graph-eventstore-alchemy's Worker layer (`Cloudflare.postgres`) builds on `Postgres.layer`, with no change to its own API.
