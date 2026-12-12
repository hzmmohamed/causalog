---
"graph-eventstore": minor
"graph-eventstore-api": minor
"graph-eventstore-testing": minor
---

A model lists its parts once, an Api exposes them by value, and a rule says how it fares under merge in the report's words (AE07, DR-70). No alias is kept (DR-15):

- `Model.make(name, { events, commands: [...], queries, rules })`: `events` replaces `registry`, and `commands` is a list of definitions. The model holds them by name, one level down (`Company.commands.AssignPackage`; its type is `CommandsByName<typeof list>`), so `InputOf<typeof Company.commands, "AssignPackage">`, `ErrorsOf`, `EmitsOf` and `ReplyOf` read it as before. A command name listed twice is a `ModelInvalid` problem, `DuplicateCommandName`. The model's own field stays `registry`.
- `CommandRegistry` (the class and `add`) and `NewCommandName` are removed; `AnyCommands` and `CommandsByName` are new. `Requirement.make(registry, name, …)` takes the event registry. `Footprint.all/shapes/freeTags/report` take a model (`Footprint.ModelCommands`: `registry` and `commands` by name), and `DomainMap.domainMap(registry, { commands })` takes a model's `commands`.
- `Rule`'s `merge: "required" | "coordinated"` is `underMerge: "holds" | "needsCoordination"` (`Rule.UnderMerge`; `Rule.Merge` is removed).
- graph-eventstore-api: `Api.make(model, { expose: { commands: [AddBook], queries: [Titles] } })` takes the model's definitions themselves; a definition the model does not hold (by name and identity) is refused. Still nothing exposed by default (DR-10); the Api's names, routes and tools are unchanged.
- graph-eventstore-testing: `Explore.run/walk/replay`, `Replicas.make/converge`, `Rules` and `Story` take a model (`Explore.ModelCommands`), not its command registry. `Replicas.MergeResult`'s `classification` is `"holds" | "needsCoordination"` and `declared` is the rule's `underMerge`. `Verify`'s report prints a declaration as `always (underMerge: needsCoordination): needs coordination`; the classification's words are unchanged. The rule lock's format (0.1 is unreleased, no version bump): each entry's `merge` field is now `underMerge` (`"holds"` / `"needsCoordination"`), and the classification, which was `underMerge` (`"holds"` / `"needs-coordination"`), is now `classification` (`"holds"` / `"needsCoordination"`). A lock file written before this change fails to decode; rewrite it with `UPDATE_VERIFY_LOCK=1`.
