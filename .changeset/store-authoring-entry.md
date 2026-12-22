---
"causalog": minor
"@causalog/postgres": patch
"@causalog/sqlite": patch
"@causalog/kv": patch
"@causalog/sync": patch
"@causalog/testing": patch
"@causalog/api": patch
"create-causalog": patch
---

`causalog/store` split by reader (ST-5, API G7c, #435).

- `causalog`: **breaking.** `causalog/store` keeps what a user of a store needs: the reader and writer services, positions and subscriptions, capabilities, `Store`, `DraftEventChain`, filters as data (`makeLineageEventFilter` stays), `Export` and `Import`, retention, `DeviceClock`, the query registry, `describeQuery`, `Footprint`, `ErrorCatalogue` and the store errors (55 names). What only a store or sync author calls moves to a new entry, `causalog/store/authoring` (77 names): the store implementation kit (`projectLayer`, `readerOf`, `writerOf`, `EventStoreShape`, `EncodedEventNode`, `ReadContext`, `RangeRead`, `StoreLayout`, …), `ReducerSql`, `AliasTable`, the append checks (`ensureEmittable`, `isInputSlot`, `isNodeRef`), the reference matcher (`filterMatcher`, `matchesPayload`, `windowContains`, `MatchableEvent`, `LineageIds`, …), hashing and ids on the wire (`hashEvent`, `hashCanonical`, `canonicalStringify`, `CanonicalRefusal`, `EventIdSchema`, `EventIdString`, `EventTagSchema`), the registry's shape helpers (`backlinkTargets`, `isOptionalBacklink`, `isRequiredFromNow`, `isUnionBacklink`, `backlinkTagMismatch`, `OptionalBacklink`, …), `backlinkMigrationsOf` and its types, path agreement's types, pending chains (`selectPendingChains`, `takeWithinBudget`, `chainBounds`), `resolveLocalOnlyTags` and the ancestor walk (`withAncestors`, `Ancestors`, `AncestorError`, `WithAncestors`). Import them from `causalog/store/authoring`; neither entry re-exports the other's names. `GhostNode` is renamed `AncestorNode`. `ghostTagOf` and `liveEventNodeSchema` are no longer exported.
- `@causalog/postgres`, `@causalog/sqlite`, `@causalog/kv`, `@causalog/sync`, `@causalog/testing`, `@causalog/api`: import the store author's kit from `causalog/store/authoring`. No change to their own exports.
- `create-causalog`: a new app's `AGENTS.md` names `causalog/store/authoring` in its table of entries.
