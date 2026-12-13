---
"causalog": minor
"@causalog/testing": minor
---

The library's `Actor` value (I02, DR-29). `Actor.Service<A>()` now keys an `Actor.Value<A>`: the actor's `kind` (`person`, `break-glass`, `anonymous`, `system`), its `principals` (`account` is the default principal, DR-40), `authentication` (`method`, `strength`, `at`), the digests it `presented`, `actingFor`, `identity` (a lazy effect, run at most once) and `app`, the application's own type (what the service held directly in 0.1). New: `Actor.make`, `Actor.test`, `Actor.anonymous`, `Actor.system` (in process only: decoding a system actor fails), `Actor.decode`/`Actor.schema`, `Actor.provide`, `Actor.asSystem`, `Actor.atLeast`, `Actor.within`, `Actor.Strength`, `Actor.Method`; `Access` (new) with `Access.Policy`, `Access.allowAll` and `Access.Digest`. `Commands.run` now always requires the actor, whether or not the command reads it. `@causalog/testing` exports `testActor`, and `Verify.model` takes an `actor` option (default: the caller's actor, else the system actor `causalog/verify`) for its setups and commands.

**Migrating:**

```ts
// Before
const AppActor = Actor.Service<{ readonly userId: string }>()
const actor = yield* AppActor            // actor.userId
program.pipe(Effect.provideService(AppActor, { userId }))

// After
const actor = yield* AppActor            // actor.kind === "person" ? actor.app.userId : …
program.pipe(Actor.provide(Actor.make({
  principals: { account: userId },
  authentication: { method: "EXTERNAL", strength: "SINGLE", at: DateTime.nowUnsafe() },
  app: { userId },
})))
// In tests: Actor.provide(Actor.test({ userId })); in jobs: Actor.asSystem("nightly")
```
