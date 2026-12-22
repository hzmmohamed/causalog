---
"@causalog/testing": minor
"@causalog/sync": minor
"create-causalog": minor
---

The rule lock moved to the core as `Deployment.Lock` (DP-3). **Breaking** for `@causalog/testing`: `Lock`'s `Entry`, `LockFile`, `entryOf`, `of`, `render`, `hash`, `parse` and `compare` (from `@causalog/testing/internal`) are re-exports of `Deployment.Lock`; they behave as before. `Lock.check`, `Lock.updateRefusal` and `UPDATE_ENV` stay in `@causalog/testing`.

`@causalog/sync`: the hub's `Sync.recentRegistries` takes `since: DateTime.Utc`, so it is the gate's `devices.recorded` as `(since) => Sync.recentRegistries({ since })`; `days` and `now` still work.

`create-causalog`: the template's `src/migrate.ts` runs `Deployment.gate` before it applies the schema. With `DEPLOYED_MANIFEST` set, it checks the registry against the manifest kept at that path and writes the new manifest there.
