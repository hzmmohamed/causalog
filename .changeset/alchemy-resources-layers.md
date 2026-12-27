---
"@causalog/alchemy": minor
"causalog": patch
"@causalog/testing": patch
---

`@causalog/alchemy`'s resources take their id first, and its Postgres Layers their registry first (AL-2, AL-6, AL-8).
**Breaking** for a stack and for a Worker or function that builds the store.

- **`Causalog.Gate(id, { model, lock?, domains?, devices? })`** replaces `Causalog.gate(model, options)`. The gate
  is a resource under the id it is given, as `Causalog.StoreSchema(id, { model, … })` is, and the registry's
  evolution is checked against the registry the last deploy recorded under the same id. `gate` named its resource
  `` `${model.name}Gate` ``: **to keep a deployed gate, pass that id**, as the examples do
  (`Causalog.Gate("CompanyGate", { model: Company })` for a model named `Company`). A gate under a new id has no
  recorded registry, so its first deploy skips the evolution check.
- **`Gate` and `StoreSchema` are each a value and a type**: the constructor, and the resource
  (`GateProvider()` is a `Layer` of `Provider.Provider<Causalog.Gate>`). The root entry no longer exports `gate`,
  `GateResource` or `StoreSchemaResource`. `GateOptions` holds `model`. The resource types recorded in the stack's
  state, `Causalog.Gate` and `Causalog.StoreSchema`, are unchanged.
- **`CausalogCloudflare.layerPostgres(registry, connection, options?)`** replaces
  `CausalogCloudflare.postgres(connection, { registry, … })`, and **`CausalogAws.layerPostgres(registry, cluster,
  options?)`** replaces `CausalogAws.postgres(cluster, { registry, … })`. `WorkerPostgresOptions` and
  `AwsPostgresOptions` hold no `registry`, `live` or `migrate`: the store runs with both `false`, as before. Neither takes a type parameter any more: drop the `<Reg>` argument where you passed one (`WorkerPostgresOptions<Reg>` becomes `WorkerPostgresOptions`); nothing changes at run time.
- The subpaths `./Cloudflare` and `./Aws` keep Alchemy's casing; every other subpath of causalog's packages is
  lowercase. The README states the rule.

`causalog` and `@causalog/testing`: their doc comments and the error catalogue's `DeployRefused` name
`Causalog.Gate`. No API change.
