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
- **`app`**: the application's own value (a courier's name and depot, say). Only a person or a break-glass actor
  carries one; an anonymous or system actor's `app` is `undefined`.

The application declares its actor as a class, once per model:
`class Member extends Actor.Service<Member>()("Member", { app: S.Struct({ name: S.String }) }) {}`. The class is a
typed view of the one actor slot, not a slot of its own: `Member.app` reads the application's value as an `Option`
(`Some` for a person and a break-glass member, `None` for the anonymous and system actors), `Member.actor` reads the
whole actor, and `Member.provide(actor)` runs an effect as `actor`, as `Actor.provide` does. `app`'s schema is what a
transport decodes the value with (`Actor.Host.schema(Member)`). `Model.make(name, { …, actor: Member })` records the
class, and then a command that reads another actor class through its `app` or `actor` does not compile. Only those
two reads are checked: as a key, the class names the slot itself, so a command that reads it with `yield* Member` or
`Effect.service(Member)` is not checked. Read the actor through `Member.app` or `Member.actor`.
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

Credentials are built under `Authentication.Credential`: `Credential.bearer(token)`, `Credential.cookie(value)` and
`Credential.serviceKey(id, secret)`. A credential's type is `Authentication.AnyCredential` (a cookie, a bearer token or
a service key). A provider is a value, `Authentication.Provider<Claims>`, typed by the claims it delivers: `oneOf`'s
claims are the union of its providers', and `test`'s are those its table gives.

`Api.withAuthentication(api, { provider, actor, credential?, anonymous? })` puts the port in front of every exposed
command and query, over HTTP, RPC and MCP alike. The provider travels with the Api, so the host provides no
`Authentication` layer, and `actor` is given the provider's answer with its claims typed. Without `provider`, the
Api authenticates with the provider in the environment (`Authentication.layer(provider)`), whose claims are
`unknown`. A request without a credential is `Unauthenticated` unless `anonymous:
true` (then it runs as `Actor.anonymous`); a credential the provider refuses is `Unauthenticated` either way. Over
HTTP, `Unauthenticated` is a 401 and `AuthenticationUnavailable` a 503, each with a tagged JSON body
(`{ "_tag": "Unauthenticated" }`); on a watch, the refusal is the stream's last event.

```ts example
import { Effect, Option, Schema as S } from "effect"
import { Actor, Authentication, Model, Registry } from "causalog"
import { Memory } from "causalog/memory"
import { Api } from "@causalog/api"

const registry = Registry.define({
	Members: {
		MemberRegistered: { payload: { name: S.String }, oneFactPer: ["name"] },
	},
})

/** What the application knows about whoever runs a command: a member, by name. */
class Member extends Actor.Service<Member>()("Member", { app: S.Struct({ name: S.String }) }) {}

const { Command } = Model.kit(registry)

/** Registers the member running it: the handler reads the actor; nothing in the input says who that is. */
const JoinLibrary = Command.make("JoinLibrary", {
	description: "Register the member running it.",
	offline: true,
	input: {},
	emits: ["MemberRegistered"],
	reply: S.Struct({ name: S.String }),
	handle: (_input, chain) =>
		Effect.map(Member.app, (app) => {
			// `app` is there for a person and for a break-glass member; an anonymous or system actor has none.
			const name = Option.match(app, { onNone: () => "nobody", onSome: (member) => member.name })
			return {
				chain: chain.add("member", { tag: "MemberRegistered", payload: { name }, backlinks: {} }),
				reply: { name },
			}
		}),
})

const Library = Model.make("Library", {
	events: registry,
	commands: [JoinLibrary],
	queries: [],
	rules: [],
	actor: Member,
})

/** In a test, a table of tokens; in production, `Oidc.provider` below. */
const provider = Authentication.test({ "token-mary": { subject: "Mary" }, "token-down": "unavailable" })

/** Every request's actor, from the provider's answer: the member's name is the token's subject. */
const LibraryApi = Api.withAuthentication(Api.make(Library, { expose: { commands: [JoinLibrary], queries: [] } }), {
	provider,
	actor: (authenticated) => Authentication.toActor(authenticated, { app: (a) => ({ name: a.subject.id }) }),
})

export const handler = Api.toWebHandler(LibraryApi, Memory.layer(registry))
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
import { Authentication, Model, Registry } from "causalog"
import { Memory } from "causalog/memory"
import { Api } from "@causalog/api"
import { Oidc } from "@causalog/auth-oidc"

const registry = Registry.define({ Members: { MemberRegistered: { payload: { name: S.String }, oneFactPer: ["name"] } } })
const { Command } = Model.kit(registry)
const Register = Command.make("Register", {
	description: "Register a member, by name.",
	offline: true,
	input: { name: S.String },
	emits: ["MemberRegistered"],
	handle: (input, chain) => chain.add("member", { tag: "MemberRegistered", payload: input, backlinks: {} }),
})
const Library = Model.make("Library", { events: registry, commands: [Register], queries: [] })
const LibraryApi = Api.make(Library, { expose: { commands: [Register], queries: [] } })

/** The provider, a value: it verifies tokens against the issuer's published key set, fetched on first use. */
const provider = Oidc.provider({
	issuer: "https://id.example.com/",
	audience: "https://api.example.com",
	jwks: "https://id.example.com/.well-known/jwks.json",
	claims: S.Struct({ email: S.optional(S.String) }),
})

/** The actor's `app` carries the token's email claim: `actor` is given the claims typed by the provider's schema. */
const served = Api.withAuthentication(LibraryApi, {
	provider,
	actor: (authenticated) =>
		Authentication.toActor(authenticated, { app: (a) => ({ issuer: a.subject.issuer, email: a.claims.email }) }),
})

/** The key set is fetched with the client the host provides: no `Authentication` layer. */
export const handler = Api.toWebHandler(served, Layer.mergeAll(Memory.layer(registry), FetchHttpClient.layer))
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
`Authentication.oneOf(Oidc.provider(options), serviceKeys)` passes it on to the next provider. `Oidc.provider(options)`
is a value, built with no effect: over a remote key set, its `authenticate` needs an `HttpClient`, and the set is
built on the first call and kept as long as the provider; over keys given in place it needs nothing.
`Oidc.layer(options)` is `Authentication.layer(Oidc.provider(options))`, and `Oidc.betterAuth({ baseURL })` fills
the options for Better Auth's key set; the package's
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
