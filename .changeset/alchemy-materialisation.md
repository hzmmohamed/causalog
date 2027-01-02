---
"@causalog/alchemy": minor
---

`Causalog.Materialisation`: a warm query's tables, or a declared projector's, filled to the store's head before the
deploy returns.

- **`Causalog.Materialisation(id, { model, query, schema, url })`** runs `Backfill.run` of the query's warm unit over
  `url` from the deploying machine, noting `<query>: <checkpoint> of <head> events` as it goes; its attributes are
  `{ query, fingerprint, head }`. `{ projector, url }` fills a declared projector, and replays it when its
  `.version` changes. `Causalog.providers()` includes its provider (`Causalog.MaterialisationProvider`).
- **Generations.** A changed fold plans an update that fills the new tables; the previous generation is kept (a
  rollback finds it filled) and the one before is dropped. Removing the resource drops the generations it holds. A
  declared projector's tables stay.
- **Time.** A fill cut off by `timeout` (30 minutes unless given) fails with a `MaterialisationIncomplete` naming the
  query, its checkpoint and the head (with `runOn`, before any slice answered, it says those are unknown); the next
  deploy goes on from there, and no event is applied twice.
- **Plain props.** The stack's state holds the query's name and fingerprint, the schema and the connection string as
  a `Redacted` (which Alchemy writes in the clear unless its state store encrypts it); the query, the model and the
  projector stay in the deploying process.
- **`runOn: { invoke, slice }`** fills in slices on a function inside the database's network. `CausalogAws.backfill`
  answers a slice request (`BackfillProgress`, or `BackfillRefused` when the function does not hold the query or its
  fingerprint differs), and `CausalogAws.serveBackfill` registers it in a function's construction phase. A failed
  slice is retried; the third failure in a row fails the apply.
- `@causalog/projection-postgres` is now a dependency.
