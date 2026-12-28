---
"causalog": minor
"@causalog/api": patch
"@causalog/atom": patch
"@causalog/sync": patch
"@causalog/testing": patch
"create-causalog": patch
---

The actor's names and the deployment pair (AU-1, AU-8, AU-9, AU-10, DP-4).

- **The actor's slot is `Actor.Actor`** (it was `Actor.Identifier`), so a command run without an actor reads
  `EventStore | Actor` in its requirements.
- **The host's plumbing is under `Actor.Host`.** `Actor.Host.key`, `Actor.Host.Any`, `Actor.Host.schema` and
  `Actor.Host.decode` are what `Actor.key`, `Actor.Any`, `Actor.schema` and `Actor.decode` were. An application
  names the slot by `Actor.Actor`, reads it with `Actor.Service<App>()`, and puts an actor in with
  `Actor.provide(actor)` or the new `Actor.layer(actor)`.
- **The actor's kinds are in capitals**, like its methods and strengths: `PERSON`, `BREAK_GLASS`, `ANONYMOUS`,
  `SYSTEM` (they were `person`, `break-glass`, `anonymous`, `system`). `Actor.Kind`, `TransportKind` and the
  encoded actor `Actor.Host.schema` decodes take the new spelling; an encoded actor with a lowercase kind no longer
  decodes. No kind is stored or sent by the library itself: events take principals, `@causalog/auth-oidc` sets none,
  and the sync hub reads only `principals.account`.
- **`Actor.test` takes one options object:** `Actor.test({ app, principals, kind, authentication, … })`, every
  field optional (it was `Actor.test(app, overrides)`).
- **An actor that never authenticated has no authentication time.** `actor.authentication.at` is an
  `Option<DateTime.Utc>`: `None` for `Actor.anonymous` and `Actor.system(name)` (they held the epoch), `Some` for
  a person. `Actor.make` still takes a `DateTime.Utc`, and the encoded actor still carries an ISO string.
  `Actor.within` is false for an actor with no time (it compared the epoch with the clock).
- **`Actor.make`, `Actor.test` and `Authentication.toActor` return `Actor.Person<App>`** unless `kind` says
  `BREAK_GLASS` (then `Actor.BreakGlass<App>`); they returned the union.
- **`Deployment.diff(previous, next)` and `Deployment.evolutionOf(previous, next)`** name their sides as
  `Registry.evolution` does: `previous` is what is deployed, `next` what is wanted. Only the parameter names
  changed; the order and the result are the same.

`@causalog/api`, `@causalog/atom`, `@causalog/sync`, `@causalog/testing`: their types and code name the slot
`Actor.Actor` and read it through `Actor.Host.Any`. `create-causalog`: the template's offline test does.

**Migrating:**

| Before | After |
|---|---|
| `Actor.Identifier` | `Actor.Actor` |
| `Actor.key` | `Actor.Host.key` |
| `Actor.Any` | `Actor.Host.Any` |
| `Actor.schema(app)` | `Actor.Host.schema(app)` |
| `Actor.decode(app)` | `Actor.Host.decode(app)` |
| `Layer.succeed(Actor.Any, actor)` | `Actor.layer(actor)` |
| `actor.kind === "person"` | `actor.kind === "PERSON"` |
| `"break-glass"` (`Actor.make({ kind: "break-glass", … })`) | `"BREAK_GLASS"` |
| `"anonymous"` (a kind, and an encoded `{ kind: "anonymous" }`) | `"ANONYMOUS"` |
| `"system"` | `"SYSTEM"` |
| `Actor.test(app)` | `Actor.test({ app })` |
| `Actor.test(app, { principals })` | `Actor.test({ app, principals })` |
| `Actor.test(undefined, { principals })` | `Actor.test({ principals })` |
| `Actor.test(app, { kind: "break-glass" })` | `Actor.test({ app, kind: "BREAK_GLASS" })` |
| `Actor.test(app, { authentication: { method, strength, at } })` | `Actor.test({ app, authentication: { method, strength, at } })` |
| `Actor.test(app, { presented, actingFor, identity })` | `Actor.test({ app, presented, actingFor, identity })`: every override is a field of the one options object |
| `actor.authentication.at` (a `DateTime.Utc`) | `actor.authentication.at` (an `Option<DateTime.Utc>`): `Option.getOrUndefined(…)`, or match on it |
| `Person<App> \| BreakGlass<App>` from `Actor.make`, `Actor.test`, `Authentication.toActor` | `Person<App>`, or `BreakGlass<App>` with `kind: "BREAK_GLASS"` |
| `Deployment.diff(a, b)`, `Deployment.evolutionOf(previous, current)` | `Deployment.diff(previous, next)`, `Deployment.evolutionOf(previous, next)` (names only) |
