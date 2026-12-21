---
"causalog": minor
"@causalog/sync": minor
"@causalog/postgres": minor
"@causalog/sqlite": minor
"@causalog/kv": minor
"@causalog/atom": minor
"@causalog/api": minor
"@causalog/testing": minor
---

Sync's public contract (API G5, #368).

- `causalog`: the sync ports, their errors and the types their signatures name have a public entry, `causalog/sync-ports` (`Hub`, `SyncQueue`, `SyncInbox`, `SyncStatus`, `SyncWatermark`, `DeviceLedger`, `QuarantineStore`, `SyncAuthDenied`, `ProtocolTooOld`, `ProtocolTooNew`, `HubUnreachable`, `AuthoringClassRefused`, `AuthorMismatch`, `ChainTooLargeError`, `HandshakeRequest`, `EventChain`, `StreamSeed`, `HubService`, `QuarantinedEvent`, `LocalTagStats`, …); `causalog/internal` no longer exports them. `causalog/store` gains `Store.Core`, `Store.Hub` and `Store.Device`, what a store's layer provides, and what a surface serves a model by: `QueryRegistry`, `describeQuery`, `Footprint` and `ErrorCatalogue`. The root gains the definition types `AnyCommandDefinition`, `DefinitionOf`, `InputEncodedOf` and `ParamsOf`. `Memory.layer` is typed `Layer<Store.Device>`. The device's progress types are named by selection: `SelectionSelector`, `SelectionProgressRequest`, `SelectionProgress`, `SelectionProgressResult` (were `Scope…`).
- `@causalog/sync`: the root re-exports the fourteen port and error values and the six types above from `causalog/sync-ports`, the same objects, so a device catches a hub's refusal with `import { SyncAuthDenied } from "@causalog/sync"`. A replication selection is a kit filter: `ReplicationStream.define(name, (params) => Filter.tag(…)…)` (a leaf or an `or` of leaves), and `constant(name, filters)`. A filter the wire cannot carry is refused when the selection is made, with `SelectionNotCarried { selection, part, eventTag }` (`part`: `"role path"`, `"ids"`, `"and"` or `"occurredAt"`), never widened. `Replicator` requires a `StreamStateStore` (`ReplicatorLive` and `makeReplicator`), so forgetting one is a type error rather than a silent restart: provide `StreamState.layerMemory` or `StreamState.layerKv(kv)`. `StreamState`'s scope names are selection names: `SelectionState` (was `ScopeState`), `convergedAt` (was `scopeConvergedAt`).
- `@causalog/postgres`, `@causalog/sqlite`, `@causalog/kv`: each layer's type names what it provides and why it fails: `Postgres.layer` is `Layer<Store.Hub, Postgres.LayerError, PgClient>` (with `trackPending: true`, `Store.Hub | SyncQueue`), `Sqlite.layer` is `Layer<Store.Device, Sqlite.LayerError, SqlClient>`, `Kv.layer` is `Layer<Store.Device, Kv.LayerError>`. The ports come from `causalog/sync-ports`.
- `@causalog/atom`, `@causalog/api`: they import nothing from `causalog/internal`; the types and helpers they use come from the root, `causalog/store` and `causalog/sync-ports`.
- `@causalog/testing`: the sync ports the suite uses are the core's, from `causalog/sync-ports`; the sync laws give their replicator `StreamState.layerMemory`.

**Migrating:**

- `import { SyncAuthDenied, Hub, … } from "causalog/internal"` → `from "@causalog/sync"` (or `"causalog/sync-ports"` in a store package).
- `ReplicationStream.define(name, (p) => [makeLineageEventFilter(registry, tag, { lineage: { Tag: [p.id] } })])` → `ReplicationStream.define(name, (p) => Filter.tag(tag).tracesTo(p.id, { anyRole: "Tag" }))`, with `Filter` from `Model.kit(registry)`; several leaves are `Filter.or(…)`. A leaf with `via`, `ids` or `occurredAt`, or an `and`, now throws `SelectionNotCarried` where it used to fetch a superset.
- `ReplicatorLive.pipe(Layer.provide(…))` → also `Layer.provide(StreamState.layerMemory)` (or `StreamState.layerKv(streamStateBacking(backing))` with `@causalog/kv`), where `Layer.effect(StreamStateStore, makeMemoryStreamStateStore)` was optional before.
- `ScopeState` → `SelectionState`, `scopeConvergedAt` → `convergedAt`.
