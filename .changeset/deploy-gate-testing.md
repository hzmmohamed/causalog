---
"@causalog/testing": minor
"@causalog/sync": minor
"create-causalog": minor
---

The rule lock moved to the core as `Deployment.Lock` (DP-3). **Breaking** for `@causalog/testing`: `Lock`'s `Entry`, `LockFile`, `entryOf`, `of`, `render`, `hash`, `parse` and `compare` (from `@causalog/testing/internal`) are re-exports of `Deployment.Lock`; they behave as before. `Lock.check`, `Lock.updateRefusal` and `UPDATE_ENV` stay in `@causalog/testing`.

`@causalog/sync`: the hub's `Sync.recentRegistries` takes `since: DateTime.Utc`, so it is the gate's `devices.recorded` as `(since) => Sync.recentRegistries({ since })`; `days` and `now` still work.

`create-causalog`: the template's `src/migrate.ts` runs `Deployment.gate` before it applies the schema, and requires `DEPLOYED_MANIFEST`, the path where the deploys keep their manifest. **Breaking** for a project's deploy script: set it. With no file there, the deploy is a first deploy and writes a version 2 manifest; a later deploy checks the registry against it and fails with `GateFailed` before the schema is applied; a file that is not a version 2 manifest is refused, naming it.
