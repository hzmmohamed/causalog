# The registry: events, revisions, backlinks, domains

Read at `bfffa9d5`. Root entry: the `Registry` namespace (`define`, `optional`, `describe`, `fingerprint`,
`fingerprintOf`, `evolution`, `actorBacklinks`, `lint`, and eight types), the type `DefinedRegistry`, and the
namespaces `DomainMap` and `DomainLint`. `causalog/store` adds `SealedEventRegistry`, `EventTagSchema`,
`IdentityMode`, `OptionalBacklink`, `RequiredFromNow`, `EmittableTag` and six backlink helpers
(`api/causalog.api.md`). Compiler messages below are tsgo 7.0.0-dev.20260707.2 against the built `dist/`, from
throwaway snippets in `examples/getting-started` (deleted).

Decided and not argued with here: one literal grouped by domain, no `.add`, no `.seal()` (DR-65); `oneFactPer`
required (DR-66); `domain` for `group` (DR-C); actor backlinks role-named, on acts only (DR-D).

## What reads well

- **The literal.** `Registry.define({ Org: { DepotOpened: { payload, oneFactPer } } })`
  (`examples/company/src/Company.ts:27`) reads aloud as it is written: a domain, an event, its fields, what makes
  two recordings one fact. Nothing is said twice, and nothing has to be closed.
- **Plain fields.** `payload: { name: S.String }` instead of `S.Struct({ … })`; `backlinks: { depot:
  "DepotOpened" }` names a tag by its string, completed and checked.
- **The checks an author meets first are in the type**: a backlink to a tag no domain defines, a tag in two
  domains, a `oneFactPer` key that is not a field. The second uses a readable trick, a property whose *name* is
  the message (`RegistryDefine.ts:105`: `{ "is also defined in another domain": Tag }`).
- **Runtime refusals name the thing and often the fix**: `Registry.define: "A" has a payload field and a backlink
  both named "r"; rename one (a command's input holds both)`; `Registry.define: backlink cycle A → B → A`
  (measured, see `12-docs-and-agent-facing.md`).
- **`Registry.describe` is data**, `fingerprint` hashes exactly it, and `evolution` compares two of them. A deploy
  can keep a description as JSON. That is the right shape for a gate.

## What does not

### 1. One edge has four names, and the write name is not the read name

An event's link to its parent is declared as a **backlink**, written as a **backlink**, and read as a **parent**:

```ts
// declared — examples/getting-started/src/events.ts:24
backlinks: { book: "BookAdded", member: "MemberRegistered" },
// written — examples/getting-started/src/commands.ts:68
chain.add("loan", { tag: "BookLoaned", payload: { day }, backlinks: { book, member } })
// read — examples/getting-started/src/queries.ts:9
fold: (f) => f.list((loan) => ({ loan: loan.id, book: loan.parents.book })),
// selected in a reducer — examples/company/src/Company.ts:126
courier: f.latest("PackageAssigned", "parents.courier"),
// followed in a filter — examples/company/src/Company.ts:136
Filter.tag("PackageScanned").tracesTo(pkg, { via: "assignment.package" })
```

`backlinks`, `parents`, `via` (a "role path"), and `ancestors` on the stored event. An agent that has just
written `backlinks: { book }` will read `event.backlinks.book`, and the compiler answers with the registry's whole
type and no hint:

```
error TS2339: Property 'backlinks' does not exist on type 'StoredEventSingle<DefinedRegistry<EventsOf<{ readonly
Catalog: { readonly BookAdded: { readonly payload: { readonly title: String; readonly isbn: String; }; readonly
oneFactPer: readonly ["isbn"]; … }>>, "BookLoaned">'.
```

Inside the library the two names meet in one sentence: `addBacklink`'s `migrate` receives an event whose links are
`parents`, under a comment that says "Following `event.backlinks` needs none" (`EventRegistry.ts:500-506`).

### 2. Evolution speaks a different dialect from `define`

The four evolution methods on the result (`RegistryDefine.ts:165-210`) do not take what `define` takes.

| | `define` | the evolution method |
|---|---|---|
| payload | plain fields: `payload: { title: S.String }` | a struct: `revisePayload(tag, { payload: S.Struct({ … }), upcast })` |
| a backlink | `backlinks: { depot: "DepotOpened" }` | `addBacklink(tag, { key: "depot", target: "DepotOpened", … })` |
| optional | `Registry.optional("Tag")`; required unless said | `required?: boolean`, **optional unless said**; or `required: "from-now"` |
| agreements | not in the literal | `.agree(tag, (path, same) => […])` |

Passing plain fields to `revisePayload`, as `define` taught, fails with a message about a different thing:

```
error TS2353: Object literal may only specify known properties, and 'title' does not exist in type 'Struct<Fields>'.
```

`addBacklink(tag, { key, target })` with nothing else fails with "No overload matches this call … Property
'migrate' is missing", printing the registry; the overload that needs no `migrate` is selected by the string
`required: "from-now"`, a three-valued flag (`false`, `true`, `"from-now"`) where two of the values change which
other properties are legal.

### 3. Evolution is not in the events guide

`docs-site/guide/events.md` (67 lines) shows `define` and stops. `revisePayload`, `addBacklink`, `deprecate` and
`agree` appear only in `docs-site/guide/sync.md:143-149` (as prose) and in `examples/company/test/zoom.test.ts:60`.
"How do I change an event that is already stored" is the second question every author asks, and the answer is on
the sync page.

### 4. `Registry.evolution` does not say what it returns, and takes descriptions while its sibling takes a registry

```ts
Registry.fingerprint(registry)            // a registry
Registry.fingerprintOf(description)       // a description
Registry.evolution(previous, next)        // two descriptions → ReadonlyArray<Incompatibility>
```

`evolution` reads as "give me the evolution"; it returns what is *wrong* with one. Its findings are plain objects
with `_tag` and `message`, as are `Registry.lint`'s warnings and `Model.make`'s problems, while the deploy gate
returns strings (`09-alchemy-and-deployment.md` finding 4): four shapes for "a list of things found".
`Registry.describe` returns data; `Query.describe` returns Cypher text. One verb, two kinds of result.

### 5. The registry's type has three names, and the retired one is the one in every signature

`Registry.define` returns `DefinedRegistry<Events>` (root). Every function that takes a registry is typed
`SealedEventRegistry` (`causalog/store`) although nothing is sealed any more (DR-65 removed `.seal()`):
`Registry.describe(registry: SealedEventRegistry)`, `Model.kit<Reg extends SealedEventRegistry>`,
`Memory.layer(registry: SealedEventRegistry)`. `@causalog/testing`'s README imports `SealedEventRegistry` from
`causalog/store` to type a store factory. Under both sits the class `EventRegistry`, which `define` builds with
`.add` internally and which `causalog/store` half-exposes through helper types.

And "events" means two things one level apart: `Model.make("Library", { events: library })` takes a *registry*
under the name `events` (DR-70) and stores it as `model.registry`; `registry.events` is the record of tags.

### 6. The registry literal is printed in every error that touches anything typed by it

`DefinedRegistry<EventsOf<{ …the whole literal… }>>` is the first type argument of every query, command, filter and
chain. A four-event registry already fills three lines of each message; the company example's is nine events. The
message that matters comes after it. Measured on a command that leaves out `offline`:

```
error TS2741: Property 'offline' is missing in type '{ description: string; input: { … }; emits: "BookLoaned"[];
handle: … }' but required in type 'Definition<DefinedRegistry<EventsOf<{ readonly Catalog: { readonly BookAdded:
{ readonly payload: { readonly title: String; readonly isbn: String; }; readonly oneFactPer: readonly ["isbn"];
readonly description: "a book's addition to the catalogue"; }; readonly MemberRegistered: { ...; }; }; readonly
Lending: { ...;...'.
```

Giving the registry's type a name fixes it today, with no library change (checked: the kit, `tracesTo`'s `via`
completion and `Command.make` all still infer):

```ts
type Events = typeof library extends DefinedRegistry<infer E> ? E : never
interface LibraryEvents extends Events {}
interface Library extends DefinedRegistry<LibraryEvents> {}
export const library: Library = Registry.define({ … })
```

```
error TS2741: Property 'offline' is missing in type '{ … }' but required in type 'Definition<Library, { book:
Codec<EventIdBrand<"BookAdded">, string, EventStoreReader, never>; }, "BookLoaned", Output<Library>, readonly [],
{}, undefined, never>'.
```

Nobody is told to do this, and it takes three lines of type gymnastics because no helper names the events type.

### 7. Two type-level refusals do not say why; three checks exist only at run time

- `oneFactPer: "content"` without an `actor`:
  `Type '"content"' is not assignable to type '"content" & readonly "x"[]'.` The word "actor" is absent. The
  same file already knows the cure (finding "what reads well", the property-name message).
- A backlink to an undefined tag: four lines deep, ending in the right union of tags, readable only because the
  registry is small.
- A backlink cycle, a payload field and a backlink with one name, two actor backlinks of one principal kind: no
  type error; `define` throws. That is acceptable (they are structural), but the throws are plain `Error`s with
  no tag and no machine-readable field, unlike `Model.make`'s `ModelInvalid` with `problems`.
- The reverse gap: `oneFactPer: "content"` without an actor passes at run time when the types are bypassed
  (measured with a cast). Anything that builds a registry from data, or JavaScript, gets no refusal.

### 8. Several slots take two or three shapes

`actor: ["openedBy"]` or `actor: { openedBy: "account" }`; `authoring: "device" | "hub" | { device: { relation,
at } }`; `oneFactPer: "occurrence" | "content" | "content-per-run" | [keys]`; a backlink as `"Tag"`, `["A", "B"]`
or `optional(…)` of either. Each short form is pleasant; together they mean an agent reading one example cannot
infer the general form, and `EventDefinition`'s documentation is an ASCII table inside a comment
(`RegistryDefine.ts:36-59`) rather than per-property JSDoc an editor shows on hover.

### 9. `description` carries an unstated grammar

`Command.record` builds "Records a courier's onboarding at a depot." from the event's description
(`Command.ts:473-481`), so a description must be a lower-case noun phrase without a full stop. The type is
`string`, the property's documentation says "default: the tag", and the convention is visible only by copying
the example.

### 10. `DomainMap` and `DomainLint` are root exports of a model author's namespace count

They are tools run from a script or a test, twice in a project's life. They sit beside `Registry` and `Model` in
the root's 15 namespaces, with `Deployment` (which nothing calls, `09-alchemy-and-deployment.md` finding 2).

### 11. An id's type is written by hand, and the hand-written type checks nothing

Added 2026-12-15, after the owner noticed it in an example. The guide annotates a parameter with the raw generic
(`docs-site/guide/query-language.md:99`), and the reference example's tests write it eleven times, seven of them casts
(`examples/company/test/requirements.test.ts:18-46`, `zoom.test.ts:151-216`):

```ts
export const openLoans = (book: EventIdBrand<"BookAdded">) =>              // the guide
const pkg = "p-1" as EventIdBrand<"PackageRegistered">                      // requirements.test.ts:41
yield* CoarseOnboarded.execute({ name: "Amira", depot: depot as EventIdBrand<"DepotOpened"> })   // zoom.test.ts:151
```

The type is `EventIdBrand<T extends string = string> = Brand.Brand<T> & string` (`GraphNode.ts:4`). Checked with
tsgo:

- **A typo compiles.** `(book: EventIdBrand<"BookAded">) => book` has no error: `T` is any string, not a tag of a
  registry, so an editor completes nothing and the compiler checks nothing. An explicit generic argument in a
  public API is exactly where a human or an agent mistypes.
- **The brand is not an event-id brand.** It is Effect's generic `Brand<"BookAdded">`. A user's own
  `S.String.pipe(S.brand("BookAdded"))` is accepted where a book's id goes (`Queries.run(LoansOfBook, { book:
  mine })` compiles).
- **The root has two id types that do not relate.** `EventId` (`Brand<"EventId">`) is not assignable to
  `EventIdBrand<"BookAdded">`, nor the reverse.
- **The name** says "Brand" about a value that is an id.

The builder with completion already exists and the examples do not use it. The kit's `Id(tag)` completes the tag
and refuses a typo (`Id("BookAded")` is a type error), and the type can be taken from the value, which is
Effect's own idiom (a schema and a type of one name). This compiles today:

```ts
const { Id } = Model.kit(library)

export const BookId = Id("BookAdded")          // completed, checked against the registry
export type BookId = typeof BookId.Type        // prints as EventIdBrand<"BookAdded">

export const openLoans = (book: BookId) => …
const book = S.decodeUnknownSync(BookId)(text) // a string from a URL, no cast
```

## Proposed shape

**One word for the edge when reading (RG-1).** Keep `backlinks` where an author declares and writes; give the
stored event the same word.

```ts
// before
fold: (f) => f.list((loan) => ({ loan: loan.id, book: loan.parents.book }))
f.latest("PackageAssigned", "parents.courier")
// after
fold: (f) => f.list((loan) => ({ loan: loan.id, book: loan.backlinks.book }))
f.latest("PackageAssigned", "backlinks.courier")
```

`parents` is also the wire and column name; only the decoded event's property and the selector prefix change.
If the owner prefers `parents`, the other direction (declare `parents: { book: "BookAdded" }`) is as consistent,
but it renames the word the whole vocabulary is built on. Either way: one.

**Evolution takes what `define` takes (RG-2).**

```ts
// before
library.revisePayload("BookAdded", { payload: S.Struct({ title: S.String, isbn: S.String, pages: S.Int }), upcast })
library.addBacklink("BookReturned", { key: "desk", target: "DeskOpened", required: "from-now" })
library.addBacklink("BookReturned", { key: "desk", target: "DeskOpened", migrate })
// after
library.revisePayload("BookAdded", { payload: { title: S.String, isbn: S.String, pages: S.Int }, upcast })
library.addBacklink("BookReturned", { desk: "DeskOpened" }, { requiredFrom: "now" })
library.addBacklink("BookReturned", { desk: Registry.optional("DeskOpened") }, { migrate })
```

The backlink is written `{ key: target }` with `Registry.optional` as in the literal; what is special about
adding one late (it is required only from now, or old events get it from `migrate`) is the third argument.

**Name the result of `evolution` (RG-4).** `Registry.incompatibilities(previous, next)` or
`Registry.canFollow(previous, next)`; accept a registry or a description in both positions. One `Finding` shape
(`{ _tag, message, …fields }`) shared by `Registry.lint`, `Registry.incompatibilities`, `Model.make`'s problems and
the deploy gate.

**One public name for the type (RG-5).** `Registry.Registry` (or `Registry.Any`) as the bound every signature
uses; `DefinedRegistry<Events>` stays the precise result; `SealedEventRegistry` becomes an alias in
`causalog/store` and leaves the docs. `Model.make`'s result exposes `events` (the registry) to match its input, or
the input is renamed back; DR-70 chose `events:` for the input, so the cheap fix is `model.events`.

**A named registry type by default (RG-6).** Ship the helper and teach it on the events page:

```ts
const definition = Registry.define({ … })
export interface Library extends Registry.Named<typeof definition> {}
export const library: Library = definition
```

`Registry.Named<R>` is `DefinedRegistry<EventsOf…>` re-wrapped so an interface can extend it in one line. The
template and both examples use it; every later error then prints `Library`.

**Messages in the type (RG-7).** Apply the file's own trick to the two silent refusals:

```ts
// oneFactPer without an actor, after
Type '"content"' is not assignable to type '{ "\"content\" needs an actor: add actor: [\"<backlink>\"]": never }'
```

and throw one tagged `RegistryInvalid` with `problems`, as `ModelInvalid` does, instead of bare `Error`s. Run the
type-level checks again at run time (the `"content"` one is missing), so data-built registries are refused too.

**Ids are named by the kit, never by a generic argument (RG-11, RG-12, RG-13).** The guide and both examples
declare each id once, `const BookId = Id("BookAdded")` and `type BookId = typeof BookId.Type`, and the casts in
the tests go (ids come from command results, or from `BookId.parse`, QR-1). `EventIdBrand` leaves the root; where
a type-only position needs an id, `Registry.IdOf<typeof library, "BookAdded">` is constrained by the registry, so
it completes and refuses a typo; the public name becomes `EventId<Tag>`, with today's untagged `EventId` as
`EventId<string>`. The brand itself becomes an event-id brand (for example `Brand<"causalog/EventId"> &
Brand<Tag>`), so a foreign brand named after a tag is refused and a tagged id is assignable to the untagged one.

## Ideas

| Id | Idea | Cost | Breaks API? | Confidence | Finding |
|---|---|---|---|---|---|
| RG-1 | One word for the edge on the read side: `event.backlinks`, selector `"backlinks.x"` (or `parents` everywhere) | M | yes | high | 1 |
| RG-2 | Evolution methods take `define`'s shapes: plain fields; `{ key: target }` with `optional`; `requiredFrom`/`migrate` as options | M | yes | high | 2 |
| RG-3 | An "Changing an event" section on the events page, with `revisePayload`, `addBacklink`, `deprecate`, `agree` as compiled examples | S | no | high | 3 |
| RG-4 | `Registry.incompatibilities` (for `evolution`), taking registries or descriptions; one `Finding` shape for lint, evolution, model problems, gate | S | yes | med | 4 |
| RG-5 | One public registry type name in signatures; `SealedEventRegistry` out of docs; `model.events` | S | yes (names) | high | 5 |
| RG-6 | `Registry.Named<typeof r>` and the three-line named-registry pattern in the guide, examples and template | S | additive | high | 6 |
| RG-7 | Property-name messages for `"content"` without actor and for an unknown backlink target; tagged `RegistryInvalid` with `problems`; type checks repeated at run time | S | no | high | 7 |
| RG-8 | Per-property JSDoc on `EventDefinition` (hover shows it); one documented general form per slot, short forms as sugar | S | no | med | 8 |
| RG-9 | `description` documented as a noun phrase, with a lint warning (`Registry.lint`) when it starts with a capital or ends with a full stop | S | no | med | 9 |
| RG-10 | `DomainMap`, `DomainLint` (and `Deployment`) under one `causalog/tools` entry or a `Registry.domains` sub-namespace | S | yes | low | 10 |
| RG-11 | Guide and examples never write `EventIdBrand<"…">`: `const BookId = Id("BookAdded")`, `type BookId = typeof BookId.Type`; no casts on ids in the example tests | S | no | high | 11 |
| RG-12 | `EventIdBrand` out of the root; `Registry.IdOf<typeof r, "Tag">` constrained by the registry; one public name `EventId<Tag>` | S | yes (names) | med | 11 |
| RG-13 | The brand is an event-id brand: a foreign brand named after a tag is refused, a tagged id is assignable to the untagged one | M | yes (types) | med | 11 |

## Where the shipped API diverges from target-api.md

- §1 sketches `Domain.make(…).add(…)` modules merged by `Registry.merge`; DR-65 replaced it with one literal, and
  the table at the top of `target-api.md` says so. `use(hr, ["PersonHired"])` imports, and with them the 2–3×
  type-cost win of per-domain kits, are not built: every kit is typed by the whole registry.
- `identity:` is `oneFactPer:` (DR-66), `horizon`, `storage`, `Personal.field` are not in `define` (later
  milestones; `Model.make` has `horizonOnly` instead of a per-tag `horizon`).
- `agree` is a method on the result, not a slot of the tag as §1 shows.
- `actor("AccountOpened")` as a backlink wrapper became the separate `actor:` slot listing keys.

## Not verified

- The type cost of `Registry.Named` on a 100-event registry (`pnpm bench:types` was not run).
- Whether renaming `parents` on the decoded event touches the id format's test vectors (it should not: the
  stored member is not renamed).
- `DomainMap` and `DomainLint` were read by signature only.
- RG-13's type cost on a large registry, and whether `DistributedEventIdBrand` (union backlinks) keeps working
  with a compound brand.
