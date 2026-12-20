# @causalog/auth-oidc

Bearer tokens (JWTs) verified against an issuer's key set (JWKS), behind [causalog](../causalog#readme)'s
`Authentication` port. Any OpenID Connect provider, or any issuer that publishes a key set, works: a request's
token is verified, its `iss`, `aud`, `exp` and `nbf` are checked, and its claims become `Authenticated`, typed by
a schema you give. Sessions, cookies and sign-in ceremonies stay with the provider.

```sh
npm install causalog @causalog/auth-oidc effect
```

Coding agents: read `node_modules/causalog/AGENTS.md` first (the rules of the API, a complete model, the
mistakes it prevents).

```ts
import { Layer, Schema } from "effect"
import { FetchHttpClient } from "effect/http"
import { Authentication } from "causalog"
import { Oidc } from "@causalog/auth-oidc"

const AuthLive = Oidc.layer({
  issuer: "https://id.example.com/",
  audience: "https://api.example.com",
  jwks: "https://id.example.com/.well-known/jwks.json",   // or the keys themselves: { keys: [...] }
  claims: Schema.Struct({ email: Schema.optional(Schema.String) }),
}).pipe(Layer.provide(FetchHttpClient.layer))

// Or a provider, composed with others:
const provider = Authentication.oneOf(yield* Oidc.bearer(options), serviceKeys)
```

- **`Oidc.layer(options)`** is the `Authentication` service; **`Oidc.bearer(options)`** the provider (an Effect
  that needs an `HttpClient` and a `Scope` for a remote key set, nothing for keys given in place).
- **A bad token** (malformed, longer than `maxTokenLength`, expired, not yet valid, another issuer or audience, a
  key the set does not hold, a bad signature, claims the schema refuses) is `Unauthenticated` (401). Any other
  credential (a cookie, a service key) is `Unauthenticated` too, so `Authentication.oneOf` passes it on.
- **A key set that cannot be fetched** is `AuthenticationUnavailable` (503): the token was not judged.
- **The key set** is fetched with `effect/http`'s client and cached (`effect/jose`'s `Jwks.makeRemote`): ten
  minutes by default, concurrent requests share one fetch, a key id the set does not hold fetches it again (a
  rotated key) at most once per cooldown (30 seconds). `remote: { timeToLive, cooldown, timeout, maxKeys,
  maxResponseBytes }` changes them.
- **`Authenticated`**: the subject is `{ issuer: iss, id: sub }`, as the token gives it (the keyed digest of
  subjects is I04, milestone 0.4); `method` is `EXTERNAL`; `strength` from `amr` (`hwk` is `HARDWARE`, `mfa`
  is `MULTI`, otherwise `SINGLE`; `strength` replaces it); `at` is `auth_time` (else `iat`); `session` is `sid`;
  `expiresAt` is `exp`; `claims` what the `claims` schema decodes (`{}` without one).
- **Defaults:** every asymmetric algorithm `effect/jose` verifies (RS*, PS*, ES*, EdDSA; `algorithms` narrows
  them; HMAC is never accepted); tokens longer than 8192 characters are refused before anything else is done
  with them (`maxTokenLength`); no clock tolerance (`clockTolerance`).

`effect/jose` is marked unstable in Effect 4: this package follows the workspace's `effect` (4.2.1).

## Providers

**better-auth.** Its JWT plugin signs tokens (its `/token` endpoint, or the `set-auth-jwt` header) with EdDSA and
publishes its key set at `${basePath}/jwks`; issuer and audience are its `baseURL` unless `jwt.issuer` and
`jwt.audience` say otherwise:

```ts
Oidc.layer(Oidc.betterAuth({ baseURL: "https://app.example.com" }))   // basePath "/api/auth" by default
```

Do not enable its organization plugin: memberships and invitations are domain events.

**Auth0.** `jwks: "https://<tenant>/.well-known/jwks.json"`, `issuer: "https://<tenant>/"` (with the trailing
slash), `audience`: the API identifier the access token was requested for.

**Clerk.** `jwks: "https://<frontend-api>/.well-known/jwks.json"`, `issuer: "https://<frontend-api>"`. Clerk's
session tokens carry no `aud`: use a JWT template that sets one, and request that template's token.

**Amazon Cognito.** `jwks: "https://cognito-idp.<region>.amazonaws.com/<pool-id>/.well-known/jwks.json"`,
`issuer: "https://cognito-idp.<region>.amazonaws.com/<pool-id>"`. ID tokens carry `aud` (the app client id);
access tokens carry `client_id` instead, so verify ID tokens, or add `aud` with a pre-token-generation trigger.

**Keycloak.** `jwks: "<base>/realms/<realm>/protocol/openid-connect/certs"`, `issuer: "<base>/realms/<realm>"`;
`audience`: the client named by an audience mapper (by default access tokens name `account`).
