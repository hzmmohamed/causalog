---
"graph-eventstore": minor
"graph-eventstore-postgres": patch
"graph-eventstore-sqlite": patch
"graph-eventstore-api": patch
"graph-eventstore-testing": patch
"graph-eventstore-alchemy": patch
---

The root entry holds what a model author uses; the store contract moves to `graph-eventstore/store` (AE10, DR-71). Names move; none is renamed, and no alias is kept (DR-15).

- **`graph-eventstore`** (40 names): `Registry`, `Model`, `Rule`, `Requirement`, `Filter`, `Actor`, `Commands`, `Queries`, the `EventStore` service, `Deployment`, `DomainMap`, `DomainLint`; the types `EventId`, `EventIdBrand`, `StoredEvent`, `Fold`, `Query`, `AnswerOf`, `DefinedRegistry`, `CommandDefinition`, `CommandSuccess`, `CommandDomainError`, `CommandInfrastructureError`, `CommandHandlerDefect`, `RequirementErrorInfo`, `CommandName`, `InputOf`, `ErrorsOf`, `ReplyOf`; and the errors a command caller handles (`RequirementFailed`, `RequirementViolation`, `OptimisticLockError`, `PersistedStorageError`, `ChainExecutionError`, `UndeclaredEventEmitted`, `MissingCausalParent`, `InvalidBacklinkTag`, `PathAgreementViolated`, `EventNotFoundError`, `DeprecatedEventEmitted`).
- **`graph-eventstore/store`** (new, 115 names): the store contract, for store packages and code that appends or reads directly: `EventStoreReader`, `EventStoreWriter`, `EventStoreShape`, `Position` and subscriptions, `Prunable`, `Sequenced`, `RangeRead`, `ReadContext`, `DraftEventChain`, filters as data (`LineageEventFilter`, `FilterExpr`, `filterMatcher`, …), hashing (`EventIdSchema`, `hashEvent`, `canonicalStringify`, …), the registry's shape (`SealedEventRegistry`, `backlinkTargets`, …), backlink migrations, pending chains, `StoreLayoutTooNew` and the other store errors.
- **`graph-eventstore/internal`** (not public API) gains the command and query plumbing the Api and testing packages read: `AnyCommandDefinition`, `DefinitionOf`, `InputEncodedOf`, `EmitsOf`, `QueryRegistry`, `queryKit`, `ErrorCatalogue`, `DEFAULT_REQUIREMENT_CONCURRENCY`, …
- The store, Api, testing and Alchemy packages import contract names from `graph-eventstore/store`.
