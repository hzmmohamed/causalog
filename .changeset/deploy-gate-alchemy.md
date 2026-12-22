---
"@causalog/alchemy": minor
---

`Causalog.gate` is a Resource over the core's `Deployment.check` (DR-09), and `@causalog/testing` is no longer a peer dependency (DP-3). `Causalog.StoreSchema` computes its props from `Deployment.manifest(model, { store })`; neither resource changes the state it stores.

**Breaking:**

- `GateFailed` leaves `@causalog/alchemy`: a refused deploy fails with the core's `Deployment.GateFailed`, whose `findings` are the core's tagged findings rather than strings (`Deployment.describeFinding` gives the old line of each). Catch `Deployment.GateFailed` from `causalog`.
- `Causalog.check` and `Causalog.failures` are removed: call `Deployment.check` from `causalog`.
- The gate's `devices` option is `{ recorded: (since: DateTime.Utc) => …, published, seen?: { within: "30 days" } }` in place of `{ seen: (since: number) => …, published, days? }`. A failure of `recorded`, or a lock or baseline that cannot be read, fails the deploy rather than adding a finding.
- `Causalog.StoreSchema` now calls `Deployment.manifest`, whose Secret guard refuses a model whose query parameters hold a `Redacted` (or another value marked a secret): `StoreSchema(…)` throws while the stack is built, naming the query and the field. Such a model deployed before; give its query the secret's digest (`Actor.Digest`) instead.
