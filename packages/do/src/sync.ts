/**
 * `@causalog/do/sync`: the sync hub on a Durable Object. `SyncHub.make(registry, options)` is `Sync.layerHub`
 * (`@causalog/sync/hub`) served over HTTP on the object's unit store (`UnitStore.layer`): its `fetch` answers the
 * sync RPCs as `Sync.http` sends them. It is an entry of its own, so an application without sync installs no
 * `@causalog/sync`. Like the root entry, it loads no Node built-in.
 *
 * @since 0.1.0
 * @experimental
 */
export * as SyncHub from "./SyncHub.js"
