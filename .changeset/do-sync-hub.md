---
"@causalog/do": minor
---

The sync hub on a Durable Object: `SyncHub.make(registry, { admit, receive, backupSafe, clockAhead?, credential?, actor? })` of the new
entry `@causalog/do/sync` is `Sync.layerHub` on the object's unit store (`UnitStore.layer`), served over HTTP. Its
`fetch(request)` answers the sync RPCs as `Sync.http` sends them, on the unit in context, each caller authenticated by
the `Authentication` in context (`credential` and `actor` as `SyncRpcMiddleware.layerAuthentication` takes them). The hub keeps nothing between requests, so a device goes on syncing after the object
hibernated. `@causalog/sync` is an optional peer dependency: an application without sync does not install it.
