---
"causalog": minor
"@causalog/testing": minor
"@causalog/postgres": minor
"@causalog/sqlite": minor
"@causalog/kv": minor
"@causalog/sync": minor
"@causalog/alchemy": minor
"@causalog/api": minor
"@causalog/projection": minor
"@causalog/projection-postgres": minor
"create-causalog": minor
---

One name for a registry's type and one for an id's (RG-5, RG-12, RG-13). Every function that takes a registry is typed by `Registry.Any`; an event id is `EventId<Tag>`, branded for event ids; a model holds its registry as `events`, the name `Model.make` takes it by; and the kit's `Id(tag)` gains `parse` and `parseSync`. Nothing changes at run time: no id's bytes, registry fingerprint, wire field or OpenAPI schema moves.

- **`Registry.Any`** is the bound of every signature that takes a registry. `DefinedRegistry<Events>` stays the precise type `Registry.define` returns.
- **`EventId<Tag>`** is the one id type, at the root. `EventId` alone is the id of any event (the wire's and the store's); `EventId<"BookAdded">` is a book's, and is accepted wherever an `EventId` is. The brand is keyed by a type-only symbol, so a foreign brand named after a tag (`S.String.pipe(S.brand("BookAdded"))`) no longer passes for a book's id, and an untagged `EventId` is refused where a tag is wanted. `EventTagBrand<Tag>` (new, at the root) is the brand's interface, there so declaration files can name an id's type.
- **`Registry.IdOf<typeof registry, "Tag">`** is `EventId<"Tag">` for a type-only position, and refuses a tag the registry does not have.
- **`model.events`** is the model's registry; a model no longer has `registry`. The shapes a model is passed as follow it: `Footprint.ModelCommands`, `@causalog/testing`'s `Explore.ModelCommands`, `Rules.RuleModel` and `Story`'s `StoryModel` read `events`.
- **`Id(tag).parse(input)`** turns a value from a request into an id: an `Effect<EventId<Tag>, InputInvalid>` that fails, with an empty `path` and a message naming the tag, when the input is not an event id's form. `Id(tag).parseSync(input)` returns the id or throws that `InputInvalid`. Neither reads the store: `Id.existing(tag)` does.
- `create-causalog`: the template's `AGENTS.md` teaches `BookId.parse(text)` for an id from text.

Migration:

- `import type { SealedEventRegistry } from "causalog/store"` → `import type { Registry } from "causalog"`, and `SealedEventRegistry` → `Registry.Any`.
- `import type { EventIdBrand } from "causalog"` → `import type { EventId } from "causalog"`, and `EventIdBrand<"Tag">` → `EventId<"Tag">`; better, name it through the kit (`const BookId = Id("BookAdded")`, `type BookId = typeof BookId.Type`) or `Registry.IdOf<typeof registry, "BookAdded">`.
- `DistributedEventIdBrand<T>` (`causalog/store/authoring`) → `DistributedEventId<T>`.
- `model.registry` → `model.events`; an object passed where a model is (`Footprint.all`, `Explore.run`, `Story.make`, `Rules.check`) has `events`, not `registry`.
- A value typed `string & Brand<"Tag">` (from `S.brand(tag)`) where an id is wanted → decode it with the kit's `Id(tag)` (`Id(tag).parse(text)`), or take it from a command's result.
- A cast of a string to an id (`raw as EventIdBrand<"BookAdded">`) → `BookId.parse(raw)` or `BookId.parseSync(raw)`.
