---
"causalog": minor
"@causalog/api": minor
"@causalog/sync": minor
"@causalog/alchemy": patch
---

The `Authentication` port (I03, DR-40): `Authentication.Service`, the one interface every identity provider implements (`authenticate(credential)` to `Authenticated`, failing with `Unauthenticated` for a bad credential or `AuthenticationUnavailable` for a provider out of reach, both also root exports); `Credential` (`bearer`, `cookie`, `serviceKey`, and `credentialOf(headers)`); `Authentication.oneOf(...)`; `Authentication.test(table)`, a provider driven by a table, for tests; `Authentication.toActor` (the account is the subject's id unless mapped); `Authentication.layer(provider)`, which takes a value. `Actor.Identifier` is a type alias (it was an interface; same shape).

`@causalog/api`: `Api.withAuthentication(api, { actor, credential, anonymous })` builds each request's `Actor` from the port (`Api.authenticated()` is the request context itself). A request context may now refuse a request, only with those two errors, which every procedure declares: over RPC as tagged errors, over plain HTTP as 401 and 503 (in the OpenAPI document too).

`@causalog/sync`: `syncAuthentication()` is the hub's authentication middleware over the port; it provides `SyncCaller` as the provider's `Authenticated` (in place of the host's own caller type, `CurrentUser { sub, email }` in RouteLab) and the caller's `Actor`. `SyncGatekeeper.forCaller` takes that `Actor` (`gatekeeper<App>`). A missing or refused credential is `SyncAuthDenied`; an unreachable provider is `AuthenticationUnavailable`, which a device reads as `HubUnreachable`. Devices send credentials with `syncBearerClient(token)` or `syncCredentialsClient(headers)`. The span's `enduser.id` is the actor's account. Migration note in the package README.

`@causalog/alchemy`: a `WorkerRequestContext` may fail with the two authentication errors.
