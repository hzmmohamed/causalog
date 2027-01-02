---
title: "Imports"
---

# Imports

Which entry point a name comes from. An application imports from the entries marked **public**; a store author
adds `causalog/store` and `causalog/store/authoring`. An entry marked **internal** is for the library's own
packages: what it exports can change in any release, and its names are not part of the API. The
[reference](/reference/) lists every name of every entry; [Install](./install#the-packages) says what each package
is for.

The names below are each entry's main ones, as the guide uses them. A namespace (`Model`, `Commands`) holds the rest:
`Model.kit`, `Commands.run`.

One rule names the namespaces: **the singular defines, the plural runs**. `Command.make` defines a command and
`Commands.run` runs it; `Query.make` defines a query and `Queries.run` answers it. A definition's namespace is never
the one that runs it.

## The core: `causalog`

| Import | Kind | Names | For |
|---|---|---|---|
| `causalog` | public | `Registry`, `Model`, `Command`, `Query`, `Requirement`, `Rule`, `Filter`, `Fold`, `Reducers`, `Commands`, `Queries`, `Reaction`, `Actor`, `Authentication`, `EventId`, `StoredEvent`, `Rewrite`, `Deployment`, `DomainMap`, `DomainLint` | Defining a model and running it ([Define events](./events), [Commands](./commands), [Queries](./queries)) |
| `causalog/memory` | public | `Memory` | The memory store, for tests and the browser ([Stores](./stores)) |
| `causalog/store` | public, for store authors | `EventStoreReader`, `EventStoreWriter`, `Position`, `Store`, `DraftEventChain`, `Backlinks` | The store contract a store implements and a caller reads ([Store authors](./store-authors)) |
| `causalog/store/authoring` | public, for store authors | `projectLayer`, `readerOf`, `writerOf`, `EncodedEventNode`, `ReadContext`, `StoreLayout` | The kit a store is built from ([Store authors](./store-authors)) |
| `causalog/sync-ports` | public, for sync | `EventChain`, `PersistedEvent`, `ChainRefused`, `HandshakeRequest`, `SyncError` | The sync protocol's shapes, shared by the hub and the device |
| `causalog/internal` | internal | `planAppend`, `resolveChain`, `runMigrations` | The store kit's own helpers, shared by the stores of this repository |

## Stores

| Import | Kind | Names | For |
|---|---|---|---|
| `@causalog/postgres` | public | `Postgres`, `PostgresStoreOptions` | The Postgres store ([Deploying](./deploying)) |
| `@causalog/sqlite` | public | `Sqlite`, `SqliteStoreOptions` | The SQLite store ([Stores](./stores)) |
| `@causalog/kv` | public | `Kv`, `KvStoreOptions`, `KeyValueEntry` | The key-value store ([Stores](./stores)) |
| `@causalog/do` | public | `UnitStore`, `DurableObjectSql`, `DurableObjectStorage`, `SqlStorage`, `Limits` | The store of a Cloudflare Durable Object (`UnitStore.layer`), the object's SQL storage as causalog calls it, a `SqlClient` over it, and its limits |

## Serving, sync and the client

| Import | Kind | Names | For |
|---|---|---|---|
| `@causalog/api` | public | `Api`, `httpStatusOf`, `Refusal`, `WireError` | HTTP, RPC and MCP over a model, and typed clients ([Serve](./serve)) |
| `@causalog/api/cli` | public | `main`, `layerNode` | The causalog command ([Command line](./cli)) |
| `@causalog/auth-oidc` | public | `Oidc` | OpenID Connect tokens behind the `Authentication` port ([Identity](./identity)) |
| `@causalog/sync` | public | `Hub`, `SyncProtocol`, `SyncRpc`, `HubUnreachable` | The sync protocol ([Sync](./sync)) |
| `@causalog/sync/hub` | public | `Sync`, `Admission`, `Quarantine`, `SyncServer` | The hub ([Sync](./sync)) |
| `@causalog/sync/device` | public | `Sync`, `Replicator`, `ReplicationStream`, `PushWorker` | The device ([Sync](./sync)) |
| `@causalog/do/sync` | public | `SyncHub` | The hub on a Cloudflare Durable Object, over its unit store (`SyncHub.make`, [Sync](./sync#the-hub-on-a-durable-object)) |
| `@causalog/atom` | public | `Atoms`, `Client` | Query and command atoms ([Offline answers](./offline)) |
| `json-logic-effect` | public | `JsonLogic`, `JsonLogicRule` | The predicate language of `.where` ([Queries](./queries)) |
| `json-logic-effect/JsonLogic` | public | `evaluate`, `matches`, `toPostgres`, `toSqlite` | The same functions, one by one |

## Testing

| Import | Kind | Names | For |
|---|---|---|---|
| `@causalog/testing` | public | `Verify`, `Story`, `expectDomainMap` | Checking a model ([Verify](./verify), [Stories](./stories)) |
| `@causalog/testing/store` | public, for store authors | `Conformance`, `runDifferential`, `Capabilities` | The store laws a store passes ([Store authors](./store-authors)) |
| `@causalog/testing/sync` | public | `SyncLaws`, `SyncReplicas` | A hub and devices in one process |
| `@causalog/do/testing` | public | `DurableObjectStorage` | A Durable Object's SQL storage in Node, refusing what the object refuses (`DurableObjectStorage.make`) |
| `@causalog/testing/internal` | public, but not for applications: the laws' internal parts | `Explore`, `Replicas`, `StoreLaws`, `Shrink` | The parts `Verify.model` and the store laws are built from |

## Deploying

| Import | Kind | Names | For |
|---|---|---|---|
| `@causalog/alchemy` | public | `StoreSchema`, `Gate` | Alchemy resources: the store's schema and the deploy gate ([Deploying](./deploying)) |
| `@causalog/alchemy/Cloudflare` | public | `serve`, `layerPostgres` | A Cloudflare Worker over Neon |
| `@causalog/alchemy/Aws` | public | `layerPostgres`, `wakeQueues`, `fromSqs` | AWS over Postgres |

## Projections

The projection packages stay in the repository, but are due to leave the published entries, and a later release
replaces them: for a read model, use a query and its materialisation policy instead.

| Import | Kind | Names | For |
|---|---|---|---|
| `@causalog/projection` | public, leaving | `Combine`, `Intent`, `Freshness`, `ModelTable` | Read models in SQL tables |
| `@causalog/projection/internal` | internal | `Ast`, `SqlText` | Its own parts |
| `@causalog/projection-postgres` | public, leaving | `Runtime`, `CatchUp`, `Declaration`, `Setup`, `ReactionCursor` | The Postgres projector, and a reaction's cursor ([Reactions](./reactions)) |
| `@causalog/projection-postgres/qb` | public, leaving | `QbTable`, `QbSqlite` | Its query builder |
| `@causalog/projection-postgres/testing` | public, leaving | `withProjector`, `withStore`, `Harness` | Its test harness |
| `@causalog/projection-postgres/internal` | internal | `table`, `view`, `render` | Its own parts |
| `@causalog/projection-hosting` | public, leaving | `Drain`, `ReadFreshness` | Running projectors in a host |
| `@causalog/projection-postgraphile` | public, leaving | `SmartTags` | PostGraphile smart tags |

## Declaration paths

Every package that ships declarations also exports `<package>/types/*`. It holds no names of its own: it is
where a type error or a go-to-definition finds a declaration. Never import from it.

| Import | Kind |
|---|---|
| `causalog/types/*`, `@causalog/api/types/*`, `@causalog/atom/types/*`, `@causalog/auth-oidc/types/*`, `@causalog/do/types/*`, `json-logic-effect/types/*`, `@causalog/kv/types/*`, `@causalog/postgres/types/*`, `@causalog/projection-hosting/types/*`, `@causalog/projection/types/*`, `@causalog/projection-postgraphile/types/*`, `@causalog/projection-postgres/types/*`, `@causalog/sqlite/types/*`, `@causalog/sync/types/*`, `@causalog/testing/types/*` | internal: type declarations only |
