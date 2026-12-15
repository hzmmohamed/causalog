# Identity: `Actor`, `Authentication`, `Access` and `@causalog/auth-oidc`

Read at `bfffa9d5`. Entry points and export counts (from `api/causalog.api.md`, `api/causalog-auth-oidc.api.md`):

| Entry | Exports | Names inside (counted from `export` lines) |
|---|---|---|
| `causalog` | `Actor` (namespace) | 27: `Service`, `Any`, `key`, `Identifier`, `Value` and its four kinds, `make`, `anonymous`, `system`, `test`, `provide`, `asSystem`, `isActor`, `isSystem`, `schema`, `decode`, `atLeast`, `within`, and the `Subject.ts` vocabulary |
| `causalog` | `Authentication` (namespace) | 24: `Service`, `Provider`, `layer`, `make`, `authenticate`, `oneOf`, `test`, `toActor`, `credentialOf`, three credential constructors, `Authenticated`, `Subject`, the two errors |
| `causalog` | `Access` (namespace) | 5: `Policy`, `Request`, `allowAll`, `Subject`, `Digest` |
| `causalog` | `Unauthenticated`, `AuthenticationUnavailable` | the two errors again, at the root |
| `@causalog/auth-oidc` | `Oidc` (namespace) | 9: `layer`, `bearer`, `betterAuth`, `Options`, `BetterAuthOptions`, `TokenClaims`, `KeySet`, `RemoteOptions`, `defaultMaxTokenLength` |

## What reads well

- **Two errors, each with an instruction.** `Unauthenticated`: "Act on it: sign in again. HTTP 401."
  `AuthenticationUnavailable`: "Wait: the same credential may be good. HTTP 503."
  (`packages/causalog/src/Authentication.ts:7-10`). `oneOf` preserves the difference: unavailable wins when any
  provider could not be reached. This is the pattern the rest of the library's errors should copy.
- **No implicit anonymous.** `Commands.run` requires the actor in `R`, so forgetting it is a compile error, and
  `Actor.anonymous` has to be written out.
- **`Actor.system(name)` cannot be forged from the wire**: `Actor.schema` has no system member and `isSystem`
  checks a `WeakSet`, and the JSDoc says so.
- **`Authentication.test({ "token-mary": { subject: "mary" }, "token-down": "unavailable" })`** is a complete
  test double in one line, including the outage case.
- **`Authentication.layer(provider)` takes a value**, and the module says nothing reads the environment. The
  name follows Effect's convention; the service is `Authentication.Service`.
- **`Oidc.layer({ issuer, audience, jwks })`** is what an Effect user guesses, the option table in
  `docs-site/guide/identity.md` is complete, and the overload drops the `HttpClient` requirement when the keys
  are given in place.
- **The guide's last section** ("Three questions are kept apart") states the separation of authentication,
  authorization and requirements in a table. It is the clearest page of the site.

## What does not

### 1. The actor's requirement is called `Identifier` (AU-1)

A command run with no actor fails to compile, which is the intent. What the compiler says (checked):

```text
Commands.run(Join, { name: "x" })
  Type 'EventStore | Identifier' is not assignable to type 'never'.
```

`Identifier` is `Actor.Identifier`, `{ readonly "causalog/Actor": "causalog/Actor" }`
(`packages/causalog/src/Actor.ts:77-79`). Nothing in the message says "actor", and the fix
(`Actor.provide(…)`) cannot be guessed from the word. Every other service of the library appears in `R` under
its own name (`EventStore`). The cause is the function-shaped key: `Actor.Service<A>()` returns a fresh
`Context.Service<Identifier, Value<A>>` over one slot (`Actor.ts:133`), so there is no class whose name could
appear.

### 2. `Actor.Service<A>()` lets two application types share one slot, silently (AU-2)

```ts
const Member = Actor.Service<{ readonly name: string }>()
const Other = Actor.Service<{ readonly depot: number }>()
Effect.gen(function* () { const a = yield* Member; const b = yield* Other; return [a, b] }).pipe(
	Actor.provide(Actor.test({ name: "mary" }))
)   // compiles, R = never; `b.app.depot` is typed number and is undefined at run time
```

Checked: no error. "Every call returns a key for the same slot" (`Actor.ts:130-131`) is documented, but the
type parameter is an unchecked assertion at each call site, and `Actor.provide(actor: Value<any>)` (`:140`)
takes any actor for any of them. A library that types ids end to end asks the reader to keep this one
invariant by hand. The call also reads oddly: `Service` is a function here and a class in `Authentication`
(`Authentication.Service`), in two namespaces exported side by side.

### 3. Reading `app` needs a narrowing the type error does not name, and the library's own examples get it wrong (AU-3)

```text
const a = yield* Member; a.app.name
  error TS18048: 'a.app' is possibly 'undefined'.
```

The fix is to narrow on `kind` to `"person" | "break-glass"`. Three call sites, three answers:

- `examples/company/src/Company.ts:103-104`: `actor.kind === "person" || actor.kind === "break-glass" ?
  actor.app.name : "unknown"` (correct);
- `docs-site/guide/identity.md:96`: `actor.kind === "person" ? actor.app.name : actor.kind` (a break-glass
  member is registered under the name `"break-glass"`);
- the module's `@example`, `packages/causalog/src/Actor.ts:37`: `actor.kind === "person" ? actor.app.userId :
  "system"` (a break-glass or anonymous actor is recorded as `"system"`).

An API whose documented examples mishandle one of four cases is asking for a helper. A handler wants "the
application's value, if a person is acting"; it has to spell a two-member union every time.

### 4. Two types named `Subject` at the root, and names with two homes (AU-4)

- `Authentication.Subject` is `{ issuer, id }` (`Authentication.ts:144-147`): who the provider says signed in.
- `Access.Subject` and `Actor.Subject` are the seven-field value authorization reads
  (`access/Subject.ts:117-131`).

Assigning one to the other: `Type 'Subject' is missing the following properties from type
'Subject$1<unknown>': kind, principals, authentication, presented, and 3 more`. The `$1` is the compiler
running out of names. `Authenticated.subject`, `TestIdentity.subject` and `Access.Request.subject` are three
fields with the same name holding the two different types.

The root's header promises "One home per name: no name is exported by two entries"
(`packages/causalog/src/index.ts:5-6`). Inside the root it does not hold: `Unauthenticated` and
`Authentication.Unauthenticated` are the same class (`index.ts:19,66`; checked, they are assignable both
ways), as are `AuthenticationUnavailable`; `Digest` and `Subject` are each in both `Actor` and `Access`. An
agent asked to catch the error finds two imports and cannot tell which the codebase prefers.

### 5. `bearer` means a credential in one namespace and a provider in the next (AU-5)

- `Authentication.bearer(token)` builds a **credential** (`Authentication.ts:77`).
- `Oidc.bearer(options)` builds a **provider** (`packages/auth-oidc/src/Oidc.ts:190-205`).
- `target-api.md:400` writes `authenticate: Authentication.bearer({ jwks })`, a provider under the first
  name. Trying it: `'jwks' does not exist in type 'Redacted<string>'`.

And `Oidc.bearer` returns `Effect<Provider>`, where `Authentication.test(…)` and `Authentication.make(…)`
return a `Provider`. The core's own example composes them as if they were alike:
`Authentication.oneOf(Authentication.test({ … }), oidc, // any other provider)` (`Authentication.ts:23-26`);
the guide's prose has the working form, `Authentication.oneOf(yield* Oidc.bearer(options), serviceKeys)`
(`docs-site/guide/identity.md:167`), which is only legal inside a generator, so the composed provider cannot
be a module-level constant the way `Authentication.layer(provider)` wants it.

### 6. Typed claims are promised and erased (AU-6)

`Oidc.layer({ claims: S.Struct({ email: S.optional(S.String) }) })` decodes the claims with the schema, and
the module says they are "typed by a claims schema" (`Oidc.ts:6`). But `Provider.authenticate` returns
`Authenticated<unknown>` (`Authentication.ts:191-193`), and `Oidc.layer<Claims>` returns
`Layer<Authentication.Service>` with `Claims` dropped. The guide then casts:

```ts
// docs-site/guide/identity.md:145-148
const actor = (authenticated: Authentication.Authenticated<unknown>) =>
	Authentication.toActor(authenticated as Authentication.Authenticated<{ readonly email?: string }>, {
		app: (a) => ({ issuer: a.subject.issuer, email: a.claims.email }),
	})
```

The cast repeats the schema's type by hand; change the schema and the cast still compiles. With
`Authentication.test`, the same: `a.claims` is `'unknown'` (checked). This is the `as` at a call site the bar
rules out, in the documented happy path.

### 7. `Access` is a root namespace that does nothing (AU-7)

`Access` exports `Policy`, `Request` and `allowAll` (`packages/causalog/src/access/Access.ts`). No package
reads a `Policy`: the only uses outside the module are its own tests. The guide says so in its last paragraph
("today `Access.allowAll` is the only policy, and it is not wired into the pipeline",
`docs-site/guide/identity.md:209-210`); the module's header says "the seam authorization plugs into". An agent
asked to "restrict OpenCase to support agents" finds `Access.Policy` at the root of the library, writes
`{ name, allows: (request) => … }`, has nowhere to pass it, and may well conclude it is enforced. `Api.make`
takes no `access:` (target-api §8). A public type with no consumer is worse than no type for a
security-relevant concept: it type-checks and protects nothing.

### 8. Three casings for the actor's string enums (AU-8)

`kind` is `"person" | "break-glass" | "anonymous" | "system"` (lower kebab, `access/Subject.ts:31`); `method`
is `"PASSWORD" | "DEVICE_KEY" | …` and `strength` `"SINGLE" | "MULTI"` (screaming snake, `:40-63`); credential
tags are `"Bearer" | "Cookie" | "ServiceKey"` (Pascal, `Authentication.ts:47-62`); principal kinds are
`"account" | "person"`. `person` is both an actor kind and a principal kind, with different meanings (an actor
of kind `person` usually has the principal `account`). The company example's four-line actor construction
shows all of it at once (`examples/company/src/Company.ts:96-100`).

### 9. Smaller things (AU-9)

- `Actor.make` and `Authentication.toActor` return `Person<App> | BreakGlass<App>`; `toActor` can never build
  a break-glass actor, and `Actor.test()` likewise, so every caller narrows away a case that cannot occur.
- `Actor.test(app?, overrides?)` is positional with an optional first argument; `Actor.test(undefined, {
  principals })` is how a test sets a principal.
- `Actor.Any`, `Actor.key` and `Actor.Identifier` are plumbing for hosts, exported beside what a handler uses.
- Anonymous and system actors authenticated "at the epoch" (`Actor.ts:153`); `authentication.at` is a
  `DateTime.Utc` that is really absent. `Option` would say so.
- `Authentication.Headers` shadows the platform's `Headers` and `effect/http`'s module of the same name.
- `SyncAuthDenied` is "distinct from the `Api`'s `Unauthenticated`" (`docs-site/guide/identity.md:190`) for the
  same condition; see `06-sync.md`, SY-2.
- `Oidc.defaultMaxTokenLength` is a root export for one default; the other defaults are in JSDoc only.

## Proposed shape

**AU-1, AU-2, AU-3: declare the application's actor once, as a class.**

```ts
// before
export const Courier = Actor.Service<{ readonly name: string }>()
handle: (input, chain) =>
	Effect.map(Effect.service(Courier), (actor) =>
		chain.add("scan", { …, payload: { by:
			actor.kind === "person" || actor.kind === "break-glass" ? actor.app.name : "unknown" } }))

// after
export class Courier extends Actor.Service<Courier>()("Courier", {
	app: S.Struct({ name: S.String }),                    // also the wire schema: Actor.schema(Courier)
}) {}
handle: (input, chain) =>
	Effect.map(Courier.app, (app) =>                      // Option<{ name }>: Some for a person or break-glass
		chain.add("scan", { …, payload: { by: Option.match(app, { onNone: () => "unknown", onSome: (c) => c.name }) } }))
// Courier.actor      Effect<Actor.Value<{ name }>, never, Courier>     the whole value
// Courier.provide(actor)                                               typed by this class
```

The requirement in `R` is then `Courier`, the model has one application type by construction (`Model.make`
can take `actor: Courier` and reject a command written against another), and the slot the pipeline removes is
found from the model, not from a string key. If the function form stays, the cheap half is still worth
doing: rename `Identifier` so the error reads `EventStore | Actor`, and add `Actor.appOf(actor): Option<App>`.

**AU-4: one `Subject`.**

```ts
// before                                  // after
Authentication.Subject   { issuer, id }    Authentication.SignedIn { issuer, id }   (the field may stay `subject`)
Access.Subject / Actor.Subject             Actor.Subject only; Access re-exports nothing
import { Unauthenticated } from "causalog" import { Authentication } from "causalog"; Authentication.Unauthenticated
```

Pick one home for the two errors. The root is where a caller's other errors are, so keep them there and drop
them from the namespace's public type surface, or the reverse; not both.

**AU-5, AU-6: providers are values with their claims in the type; credentials are named as such.**

```ts
// before
const provider = Authentication.oneOf(yield* Oidc.bearer(options), serviceKeys)     // in a generator only
Authentication.toActor(authenticated as Authentication.Authenticated<{ readonly email?: string }>, { … })

// after
const oidc = Oidc.provider({ issuer, audience, jwks, claims: S.Struct({ email: S.optional(S.String) }) })
//    Authentication.Provider<{ email?: string }, HttpClient>   a value; the key set is fetched on first use
const provider = Authentication.oneOf(oidc, serviceKeys)        // Provider<{ email?: string } | ServiceClaims, …>

Api.withAuthentication(api, {
	provider,                                                    // claims flow from here…
	actor: (signedIn) => Authentication.toActor(signedIn, { app: (a) => ({ email: a.claims.email }) }),   // …to here
})
Authentication.Credential.bearer(token)                          // was Authentication.bearer
```

`Authentication.Service` stays for hosts that want the port in the environment; `layer(provider)` then
carries `Claims` as a type parameter of the service's value or, at the least, `Authentication.claims(schema)`
decodes `unknown` claims with the same schema instead of a cast.

**AU-7.** Until the pipeline reads a policy, take `Access` out of the root (keep the file, export it when A05
lands), or keep only `Access.Subject` under `Actor` as today. If it stays, its header's first sentence should
be the guide's: "not wired into the pipeline; nothing enforces a `Policy` in this release."

**AU-8.** One casing for every string enum a user writes (the repository's wire enums are screaming snake:
`"PERSON" | "BREAK_GLASS"`), or lower case throughout; and a principal kind that is not also an actor kind
(`"human"` for the principal, or `"signed-in"` for the actor kind).

## Ideas

| Id | Idea | Cost | Breaks API? | Confidence | Finding |
|---|---|---|---|---|---|
| AU-1 | The actor appears in `R` under a name that says "actor" (rename `Identifier`; better, AU-2's class) | S | no (type name only) | high | 1 |
| AU-2 | `class Courier extends Actor.Service<Courier>()("Courier", { app: schema })`: one application actor type per model, checked | M | yes | med | 2 |
| AU-3 | `Actor.appOf(actor): Option<App>` (and `Courier.app`); fix the two examples that drop break-glass now | S | additive (docs fix: no) | high | 3 |
| AU-4 | One `Subject`; one home for `Unauthenticated` and `AuthenticationUnavailable`, `Digest`, `Subject` | S | yes | high | 4 |
| AU-5 | `Oidc.provider(options)` as a value (lazy key set), credentials under `Authentication.Credential.*`; correct `target-api.md:400` | M | yes | med | 5 |
| AU-6 | `Provider<Claims>` carried to `toActor` through `Api.withAuthentication`; no cast in the guide | M | yes | high | 6 |
| AU-7 | Remove `Access` from the root until a policy is enforced, or say in its header that it is not | S | yes | high | 7 |
| AU-8 | One casing for `kind`, `method`, `strength`, credential tags; `person` not both a kind and a principal | S | yes (wire: `Actor.schema`) | low | 8 |
| AU-9 | `Actor.test({ app, principals })` as one options object; `Option` for an absent `authentication.at`; `make` returns `Person<App>` unless `kind` is given | S | yes | med | 9 |
| AU-10 | Move host plumbing (`Any`, `key`, `Identifier`, `schema`, `decode`) to `Actor.Host` or `causalog/store` | S | yes | low | 9 |

## Where the shipped API diverges from target-api.md

- **§4 `Access.policy(registry).commands({ ScanPackage: Permission.of(assignedCourier), … })`** and "authorization
  checks it against `Access.policy` before requirements run": not shipped. `Access` has a `Policy` type
  nothing reads; there is no `Permission`, no `Forbidden` (the sketch lists it among `ScanPackage`'s failures).
  Planned for 0.4 (DR-45 to DR-47); finding 7 is about what the root exports meanwhile.
- **§4 "Actor backlinks are filled by the pipeline from the `Actor`, so handlers do not mention it"**: shipped
  for backlinks (`actor: [...]` in `Registry.define`), but the reference example's `ScanPackage` still reads
  the actor in its handler to write the courier's name into the payload
  (`examples/company/src/Company.ts:284-291`), because the registry there declares no actor backlink.
- **§6 `authenticate: Authentication.bearer({ jwks })` and `DeviceKey.challenge()`** as options of `Sync.hub`:
  shipped as `Oidc.layer`/`Oidc.bearer` in `@causalog/auth-oidc` plus the separate
  `SyncRpcMiddleware.syncAuthentication()` layer; `Authentication.bearer` is a credential constructor
  (finding 5). No device-key provider (I12, 0.4).
- **§8 `Api.make(Company, { expose, access: policy })`**: shipped without `access`; authentication is added by
  wrapping, `Api.withAuthentication(api, { actor, credential?, anonymous? })`.
- **DR-29 ("`Actor.Service<A>()`, a `Context.Service` whose value type the application declares")** is the
  decision behind finding 2. It is a constraint; its API cost is that the requirement has no readable name
  and the type parameter is unchecked. AU-2 keeps the decision's content (the application declares the type)
  and changes its spelling.

## Not verified

- `Api.withAuthentication`'s source was not read; its options are taken from the guide
  (`docs-site/guide/identity.md`). Whether `Provider<Claims>` can flow through it without a wider change to
  `@causalog/api` is therefore an estimate (AU-6's cost).
- `Authentication.oneOf(Authentication.test(…), Oidc.bearer(…))` failing to compile was inferred from the
  signatures (`Effect<Provider>` against `Provider`), not compiled: no example package depends on
  `@causalog/auth-oidc`.
- AU-2's class form was not prototyped against Effect 4.2.1's `Context.Service`; the claim is only that a
  class key gives the requirement a name and one type per model.
- The README of `packages/auth-oidc` (Auth0, Clerk, Cognito, Keycloak settings) was not read.
- `docs/architecture/authentication.md` and `authorization.md` were not re-read; the decisions cited are from
  the register.
