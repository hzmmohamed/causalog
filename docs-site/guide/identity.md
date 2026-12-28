---
title: Identity
---

# Identity: actors and authentication

Every command runs as an **actor**: a value that says who is acting, how they proved it, and what the
application knows about them. Where the actor comes from is **authentication**, a port the host provides: a
provider turns a request's credential (a bearer token, a cookie, a service key) into an `Authenticated` value, and
the `Api` builds the actor from it, once per request. The model never sees a credential, and a requirement never
sees the actor.

## The `Actor` value

An actor is one of four kinds, told apart by `kind`, written in capitals like its methods and strengths:

| Kind | Who | Built with |
|---|---|---|
| `"PERSON"` | someone signed in | `Actor.make({ principals, authentication, app })`, or `Authentication.toActor` from a provider's answer |
| `"BREAK_GLASS"` | someone acting under emergency access | `Actor.make({ kind: "BREAK_GLASS", … })` |
| `"ANONYMOUS"` | no credential, where the `Api` allows it | `Actor.anonymous` |
| `"SYSTEM"` | a job, a migration, a scheduled task | `Actor.system(name)`, or `Actor.asSystem(name)` around an effect |

Every actor has the same fields:

- **`principals`**: who it is, as ids of up to four kinds (`account`, `person`, `device`, `service`), each a string.
  `account` is the default principal: it is what an actor backlink is filled from unless the registry names
  another kind.
- **`authentication`**: how it was proved: `method` (`PASSWORD`, `PASSKEY`, `EXTERNAL` for a token from an
  identity provider, `SERVICE_KEY`, …), `strength` (`NONE`, `BEARER`, `SINGLE`, `MULTI`, `HARDWARE`, in that order),
  the time `at` which it happened (an `Option`: `None` for an anonymous or system actor, which never
  authenticated), and the `session` and `key` it used, when there are any.
- **`actingFor`**: the principals of whoever this actor acts on behalf of, when it does.
- **`app`**: the application's own type (a courier's name and depot, say). Only a person or a break-glass actor
  carries one; an anonymous or system actor's `app` is `undefined`, so a handler narrows on `kind` before reading
  it.

`Actor.Service<App>()` declares the application's type and gives the key a handler reads the actor with.
`Actor.atLeast(actor, "MULTI")` and `Actor.within(actor, Duration.minutes(5))` are the helpers for a command that
wants a stronger or a more recent sign-in (`within` reads the `Clock`, and is false for an actor that never
authenticated).
`Actor.isSystem(actor)` is true only for an actor built by `Actor.system`, never for a look-alike decoded from the
wire.

`Commands.run` requires an actor, so a program that forgets to provide one does not compile: its requirements
read `EventStore | Actor`, the actor's slot, and there is no implicit anonymous. A test provides
`Actor.test({ app, principals, … })` (a person signed in with a password, with the account `"test-account"` unless
`principals` says otherwise; every field is optional), and `Actor.provide(actor)`, or `Actor.layer(actor)` as a layer, provides
any other. A host that carries an actor across a transport, or reads the slot whatever the application's type,
finds the slot's plumbing under `Actor.Host` (`key`, `Any`, `schema`, `decode`).

## The `Authentication` port

A provider is one function: it takes a `Credential` and answers `Authenticated`, or fails with `Unauthenticated`
(the credential was judged and refused) or `AuthenticationUnavailable` (the provider could not be reached, so the
credential was not judged). `Authenticated` holds the subject (`{ issuer, id }`), the method, the strength, the
time, the session, the expiry and the provider's own `claims`. It holds no role and no grant: what the actor may do
is not the provider's business.

| Name | What it does |
|---|---|
| `Authentication.layer(provider)` | the `Authentication.Service` layer, built from the value; it reads nothing from the environment |
| `Authentication.make(authenticate)` | a provider from a function |
| `Authentication.oneOf(...providers)` | tries each provider in turn: `Unauthenticated` passes the credential on to the next one |
| `Authentication.test(table)` | a provider for tests: each key is a secret, each value an identity or `"unavailable"` |
| `Authentication.credentialOf(headers, options)` | reads a credential from request headers: a bearer token, then a service key, then a named cookie |
| `Authentication.toActor(authenticated, { principals?, app? })` | a person actor from the provider's answer; its principals default to `{ account: subject.id }` |

`Api.withAuthentication(api, { actor, credential?, anonymous? })` puts the port in front of every exposed command
and query, over HTTP, RPC and MCP alike. A request without a credential is `Unauthenticated` unless `anonymous:
true` (then it runs as `Actor.anonymous`); a credential the provider refuses is `Unauthenticated` either way. Over
HTTP, `Unauthenticated` is a 401 and `AuthenticationUnavailable` a 503, each with a tagged JSON body
(`{ "_tag": "Unauthenticated" }`); on a watch, the refusal is the stream's last event.

```ts example
import { Effect, Layer, Schema as S } from "effect"
import { Actor, Authentication, Model, Registry } from "causalog"
import { Memory } from "causalog/memory"
import { Api } from "@causalog/api"

const registry = Registry.define({
	Members: {
		MemberRegistered: { payload: { name: S.String }, oneFactPer: ["name"] },
	},
})

/** What the application knows about whoever runs a command: a member, by name. */
const Member = Actor.Service<{ readonly name: string }>()

const { Command } = Model.kit(registry)

/** Registers the member running it: the handler reads the actor; nothing in the input says who that is. */
const JoinLibrary = Command.make("JoinLibrary", {
	description: "Register the member running it.",
	offline: true,
	input: {},
	emits: ["MemberRegistered"],
	reply: S.Struct({ name: S.String }),
	handle: (_input, chain) =>
		Effect.map(Effect.service(Member), (actor) => {
			// `app` is there for a person and for a break-glass member; an anonymous or system actor has none.
			const name = actor.kind === "PERSON" || actor.kind === "BREAK_GLASS" ? actor.app.name : actor.kind
			return {
				chain: chain.add("member", { tag: "MemberRegistered", payload: { name }, backlinks: {} }),
				reply: { name },
			}
		}),
})

const Library = Model.make("Library", { events: registry, commands: [JoinLibrary], queries: [], rules: [] })

/** Every request's actor, from the provider's answer: the member's name is the token's subject. */
const LibraryApi = Api.withAuthentication(Api.make(Library, { expose: { commands: [JoinLibrary], queries: [] } }), {
	actor: (authenticated) => Authentication.toActor(authenticated, { app: (a) => ({ name: a.subject.id }) }),
})

/** In a test, a table of tokens; in production, `Oidc.layer` below. */
const provider = Authentication.test({ "token-mary": { subject: "Mary" }, "token-down": "unavailable" })

export const handler = Api.toWebHandler(
	LibraryApi,
	Layer.mergeAll(Memory.layer(registry), Authentication.layer(provider))
)
```

With that handler, a `POST /commands/JoinLibrary` carrying `Authorization: Bearer token-mary` answers 200 with
`{ "name": "Mary" }`; an unknown token, or none, answers 401; `token-down` answers 503.

## Tokens from an identity provider: `@causalog/auth-oidc`

`@causalog/auth-oidc` is the provider for bearer tokens (JWTs) issued by any OpenID Connect provider, or by any
issuer that publishes a key set (JWKS). It verifies the token's signature with `effect/jose`, checks its `iss`,
`aud`, `exp` and `nbf`, and decodes its claims with a schema you give. Sessions, cookies and the sign-in ceremony
stay with the provider.

```ts example
import { Layer, Schema as S } from "effect"
import { FetchHttpClient } from "effect/http"
import { Authentication } from "causalog"
import { Oidc } from "@causalog/auth-oidc"

/** The `Authentication` service, verifying tokens against the issuer's published key set. */
export const AuthLive: Layer.Layer<Authentication.Service> = Oidc.layer({
	issuer: "https://id.example.com/",
	audience: "https://api.example.com",
	jwks: "https://id.example.com/.well-known/jwks.json",
	claims: S.Struct({ email: S.optional(S.String) }),
}).pipe(Layer.provide(FetchHttpClient.layer))

/** An actor whose `app` carries the token's email claim: what `Api.withAuthentication`'s `actor` is given. */
const actor = (authenticated: Authentication.Authenticated<unknown>) =>
	Authentication.toActor(authenticated as Authentication.Authenticated<{ readonly email?: string }>, {
		app: (a) => ({ issuer: a.subject.issuer, email: a.claims.email }),
	})
```

| Option | Meaning |
|---|---|
| `issuer`, `audience` | what `iss` and `aud` must be (one value or a list) |
| `jwks` | the key set's URL, fetched and cached, or the keys themselves (`{ keys: [...] }`) |
| `claims` | the schema of the claims the application reads; a token whose claims it refuses is `Unauthenticated` (default: none) |
| `algorithms` | the signature algorithms accepted (default: every asymmetric one `effect/jose` knows) |
| `clockTolerance` | the slack allowed on `exp` and `nbf` |
| `maxTokenLength` | longer tokens are refused before anything else (default 8192 characters) |
| `remote` | the key set's cache: `timeToLive` (10 minutes), `cooldown` (30 seconds), `timeout` (5 seconds), `maxKeys`, `maxResponseBytes` |
| `strength` | the strength from the token's claims (default from `amr`: `hwk` is `HARDWARE`, `mfa` is `MULTI`, otherwise `SINGLE`) |

The subject is `{ issuer: iss, id: sub }`, the method `EXTERNAL`, and `at` the token's `auth_time` (or `iat`).
Concurrent requests share one fetch of the key set, and a key id it does not hold fetches it again (a rotated key) at
most once per cooldown. A key set that cannot be fetched is `AuthenticationUnavailable`; every other failure
(malformed, expired, another issuer or audience, an unknown key, a bad signature, refused claims) is
`Unauthenticated`. A credential that is not a bearer token is `Unauthenticated` too, so
`Authentication.oneOf(yield* Oidc.bearer(options), serviceKeys)` passes it on to the next provider.
`Oidc.bearer(options)` is the provider itself, and `Oidc.betterAuth({ baseURL })` fills the options for
Better Auth's key set; the package's
[README](https://github.com/hzmmohamed/causalog/tree/main/packages/auth-oidc#readme) has the settings for Auth0,
Clerk, Cognito and Keycloak.

The token's subject is the provider's own id for the person, and by default it becomes the actor's `account`
principal as it is. `toActor`'s `principals` option is a function of the provider's answer, which is where an
application maps a subject to its own ids when they differ (from a claim, say). It runs synchronously, once per
request; principals computed from the history (an account looked up by subject) are planned for milestone 0.4.

## Who did it: actor backlinks

An event that records an act names its actor in a backlink, listed in the tag's `actor` field
([events](./events#who-did-it-actor-backlinks)). The command pipeline fills it from the running actor's
principal of that kind (`account` unless the registry says otherwise), so a handler never sets it and an input
never carries it. A handler that sets it anyway, or an actor without that principal (a system actor, say), dies with
`ActorBacklinkMismatched` before anything is appended.

On a hub, the same backlink is checked against the device's signed-in caller: a chain whose actor backlink names
someone else is refused with `AuthorMismatched`, and a chain holding a tag the device may not author (an
`authoring: "hub"` tag) is refused with `AuthoringClassRefused`. Both are final, and neither is an authorization
decision: they check that the events say truthfully who wrote them, which is still authentication. The sync
middleware's refusal of a missing or bad credential is `SyncAuthDenied`, distinct from the `Api`'s `Unauthenticated`
([sync](./sync#admission)).

## Authentication, authorization and requirements

Three questions are kept apart, and each is answered in one place:

| Question | Answered by | Sees |
|---|---|---|
| Who is this? | authentication: the provider, then `toActor` | the credential, never the model |
| May they do this? | an access policy (planned); today, what the `Api` exposes and whom the provider accepts | the actor |
| Is the history in a state that allows it? | the command's requirements | the events, never the actor |

**Requirements run without the actor.** The pipeline removes it from their context, so a requirement's answer
depends only on the history and stays the same on every replica, whoever asks: that is what lets `Verify` check
rules under merge. A handler reads the actor to record who acted (its actor backlinks are filled for it) or to put
the application's fields in a payload, but it cannot fail: its error type is `never`.

**There is no authorization stage yet.** The design's access policy (a `Forbidden` refusal before the requirements,
derived from relations the registry declares) is planned for milestone 0.4; today the library exports no policy,
and nothing in the pipeline reads one. Until then, what a caller may reach is decided by what the `Api`
exposes and by the provider, which refuses a credential it does not accept; on a hub, admission's write relations
and standing are functions the application gives `Sync.layerHub`
([sync](./sync#admission)). The design is in
[`authentication.md`](https://github.com/hzmmohamed/causalog/blob/main/docs/architecture/authentication.md) and
[`authorization.md`](https://github.com/hzmmohamed/causalog/blob/main/docs/architecture/authorization.md).
