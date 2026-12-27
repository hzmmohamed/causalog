---
"causalog": minor
"@causalog/api": minor
"@causalog/testing": minor
"create-causalog": minor
"@causalog/projection": patch
"@causalog/projection-postgres": patch
"@causalog/sync": patch
---

Definitions come from the kit, running from the root (FL-1, CM-6, CM-7, QR-6).

- **Breaking:** the root's `Filter`, `Requirement` and `Rule` are types only (`Filter.TagFilter`, `Requirement.Bound`, `Rule.AnyRule`), and a type-only `Command` joins them (`Command.Make`). Every value comes from the kit of a registry: `const { Command, Query, Requirement, Rule, Filter, Id, refuse } = Model.kit(registry)`. The published declarations keep them types too, so a value use fails to compile against the built package as it does against the source.
- `Rule` is in the kit: `Rule.always`, `Rule.stable` and `Rule.sometimes`, typed by the kit's registry, so `forEach` names one of its tags.
- The kit's `Requirement` holds `make`, `refuse`, `Refused`, `isRefusal`, `OtherRefusal` and `AnyRefusal`, so `new Requirement.Refused({ name })` and `Requirement.isRefusal(error)` read from the kit as they read from the root.
- **Breaking:** the root no longer exports `CommandName`, `DefinitionOf`, `InputOf`, `InputEncodedOf`, `ErrorsOf` and `ReplyOf`, the helpers that took a registry and a name. A command's types are read from the command: `Commands.InputOf<typeof LoanBook>` (new: the input `Commands.run` takes), `Commands.SuccessOf`, `Commands.FailureOf` and `Commands.RefusalsOf`.
- **Breaking:** `Queries.FoldCache.memory(options?)` is `Queries.FoldCache.layerMemory(options?)`; `makeMemory` is unchanged.
- **Breaking:** the reducers' defects are `Reducers.ValueNotInteger` and `Reducers.KeyUnresolved`, with `_tag` `"ValueNotInteger"` and `"KeyUnresolved"` (were `ReducerValueNotInteger` and `ReducerKeyUnresolved`).
- **Breaking:** `withAncestors(registry, event)` keeps the event's `backlinks` (its ids) and puts the walk at `follow`, on the event and on each ancestor: `withAncestors(registry, comment).follow.parent.follow.org.fetch` (was `.backlinks.parent.backlinks.org.fetch`). The closure node's type `ClosureBacklinks` (`causalog/store/authoring`) is `ClosureFollow`, after the `follow` field it types.
- The template (`create-causalog`) and `AGENTS.md` take `Rule` from the kit.

Migration:

- `import { Rule } from "causalog"` then `Rule.always(…)`: add `Rule` to the kit line, `const { …, Rule } = Model.kit(registry)`.
- `Filter.tag(registry, tags, options)`, `Filter.or(…)` and `Filter.and(…)` from the root: `Model.kit(registry).Filter.tag(tags, options)`, `Model.kit(registry).Filter.or(…)` and `Model.kit(registry).Filter.and(…)`.
- `Requirement.make(registry, name, …)` from the root: the kit's `Requirement.make(name, …)`; `Requirement.refuse`, `Refused`, `isRefusal`, `OtherRefusal` and `AnyRefusal`: the kit's `Requirement`.
- `InputOf<typeof Model.commands, "Name">`: `Commands.InputOf<typeof Model.commands.Name>`; `ErrorsOf<…, "Name">`: `Commands.RefusalsOf<typeof Model.commands.Name>`; `ReplyOf<…, "Name">`: `Commands.SuccessOf<…>["reply"]`; `CommandName<typeof Model.commands>`: `keyof typeof Model.commands & string`. `DefinitionOf<typeof Model.commands, "Name">`: `typeof Model.commands.Name`; `InputEncodedOf<…, "Name">`: `Schema.Codec.Encoded<(typeof Model.commands.Name)["inputSchema"]>`, the input a client sends.
- `Queries.FoldCache.memory(`: `Queries.FoldCache.layerMemory(`.
- `Reducers.ReducerValueNotInteger` and `Reducers.ReducerKeyUnresolved`, and a match on their `_tag`: `Reducers.ValueNotInteger` and `Reducers.KeyUnresolved`.
- `withAncestors(…).backlinks.x` and a node's `.backlinks.y`: `.follow.x` and `.follow.y`; `ClosureBacklinks`: `ClosureFollow`.
