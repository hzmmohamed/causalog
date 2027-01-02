---
"@causalog/alchemy": minor
---

`CausalogCloudflare.unit(api, options)` puts a model on one Durable Object: it declares one class, `<Model>Unit`,
with SQLite storage, and the Worker forwards each request to the one object, where the `Api` runs beside the unit's
store. `jurisdiction` and `locationHint` place the object; `sync` serves devices at `/sync` and `sockets` live clients
at `/events`. An overloaded or unreachable object answers 503 `StorageBusy` or `StorageUnreachable`. The package now
peers on `@causalog/do` and `@causalog/sqlite`, and optionally on `@causalog/sync`.
