---
"causalog": minor
"@causalog/api": minor
"@causalog/auth-oidc": minor
---

The application's actor as a class, providers as values, and claims typed to the actor (AU-2, AU-5, AU-6).

- **The actor is a class** (DR-29, amended): `class Courier extends Actor.Service<Courier>()("Courier", { app:
  S.Struct({ name: S.String }) }) {}`. It is a typed view of the one actor slot (`Courier.key` is
  `"causalog/Actor"`), not a slot of its own. `Courier.app` reads the application's value as an `Option` (`None`
  for the anonymous and system actors), `Courier.actor` the whole actor, and `Courier.provide(actor)` runs an effect
  as `actor`, as `Actor.provide` does. `Actor.Host.schema` and `Actor.Host.decode` take the class (its `appSchema`)
  as well as a schema. `Model.make(name, { …, actor: Courier })` records the class as `model.actor`, and a command
  that reads another actor class through its `app` or `actor` then does not compile. Only those reads are checked:
  `yield* Clerk` and `Effect.service(Clerk)` read the slot itself and are not.
- **Credentials are built under `Authentication.Credential`**: `Credential.bearer(token)`,
  `Credential.cookie(value)` and `Credential.serviceKey(id, secret)`. A credential's type is
  `Authentication.AnyCredential`.
- **A provider is typed by its claims**: `Authentication.Provider<Claims = unknown, R = never>`, where `R` is what
  its `authenticate` needs. `Authentication.test` gives its table's claims, `Authentication.oneOf` the union of its
  providers' claims and what each needs, and `Authentication.layer(provider)` needs what the provider needs.
- **`Oidc.provider(options)` is the provider, a value**, built with no effect. Over a remote key set its
  `authenticate` needs an `HttpClient`: the set is built on the first call, with that call's client, and lives as
  long as the provider. Over keys given in place it needs nothing. `Oidc.layer(options)` is
  `Authentication.layer(Oidc.provider(options))`.
- **`Api.withAuthentication(api, { provider, actor })`** takes the provider as a value: it travels with the Api, so
  the host provides no `Authentication` layer, and `actor` is given `Authenticated<Claims>` of that provider, typed.
  Without `provider`, the Api reads the provider in the environment as before, with `unknown` claims.

Nothing changes on the wire: no header, token claim or stored form.

Migration (no aliases, DR-15):

- `const Courier = Actor.Service<{ readonly name: string }>()` → `class Courier extends
  Actor.Service<Courier>()("Courier", { app: S.Struct({ name: S.String }) }) {}`. A `handle` that read
  `yield* Courier` or `Effect.service(Courier)` reads `Courier.actor` (the actor value) or `Courier.app` (the
  application's value, an `Option`): those reads are the ones `Model.make`'s `actor` check sees.
- `Authentication.Credential` as a type (`credential: Authentication.Credential`) → `Authentication.AnyCredential`,
  the union `Authentication.CookieCredential | Authentication.BearerCredential | Authentication.ServiceKeyCredential`.
  `Authentication.Credential` is now the value that builds credentials, and the published declarations keep it
  only as that value.
- `Authentication.bearer(token)`, `Authentication.cookie(value)`, `Authentication.serviceKey(id, secret)` →
  `Authentication.Credential.bearer(token)`, `.cookie(value)`, `.serviceKey(id, secret)`.
- `yield* Oidc.bearer(options)` → `Oidc.provider(options)`, with no `yield*` and no `Scope`; give its
  `authenticate` an `HttpClient` (for a remote key set) where it runs, for instance with `FetchHttpClient.layer`
  beside the Api's other services.
- A layer built around `Oidc.bearer`'s result (`Layer.effect(Authentication.Service, Oidc.bearer(options))`) →
  `Authentication.layer(Oidc.provider(options))`.
- An `Authentication.Provider<Claims>` annotation on a provider with a remote key set →
  `Authentication.Provider<Claims, HttpClient.HttpClient>`: the provider's `authenticate` now needs the client.
- A cast of the claims in `actor` (`authenticated as Authentication.Authenticated<Claims>`) → pass the provider:
  `Api.withAuthentication(api, { provider, actor: (a) => … a.claims … })`, typed with no cast.
