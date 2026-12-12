---
"graph-eventstore": minor
"graph-eventstore-api": patch
---

A command is one definition object (AE05, DR-68): `Model.kit(registry).Command.make(name, { description, offline, input, requires, emits, handle })`, over the same pipeline. No alias is kept (DR-15): the kit's `Command.make(name, metadata).withInput(…).emits(…)…build()` is gone (the builder chain stays on `CommandRegistry.defineCommand` until it is removed).

- Required: `description` (the OpenAPI operation's and the MCP tool's description, set as the input schema's annotation), `offline`, `input` (plain fields; the library makes the struct), `emits`, `handle`. Optional: `requires`, `reads`, `advisory`, `reply`, `retryOnConflict`, `limits`. Leaving a required one out does not compile.
- `requires: (input) => [Requirement.for({ … })]` replaces `.require(key, requirement, map)`. The list is read once, when the command is defined, with a stand-in input; a run whose list names other requirements dies with a defect naming the command, and a requirement listed twice is refused at definition (DR-69). A violation's `requirementName` is now the requirement's name, not a key.
- `handle(input, chain, { reads })` replaces `.handler(({ payload, filterResults }, chain) => …)` and `.handlerEffect`: it returns the chain (or `{ chain, reply }` with `reply`), or an Effect of it; a service it reads joins `execute`'s environment, as `.uses(Tag)` declared it. A tag outside `emits` does not compile.
- `reads: (input) => ({ key: filter })` replaces `.query` (an event by its id is `Filter.tag(tag).only(id)`, `.queryById`'s case); `advisory: { [read key or requirement name]: { reason } }` replaces the `{ advisory }` option of `.query` and `.require`.
- The kit's `Id` gains `Id.existing(tag)`: an id that decodes only if the store holds an event of that tag (`eventIdSchema` without the registry argument).
- graph-eventstore-api: documentation only (a command's description comes from `Command.make`'s `description`).
