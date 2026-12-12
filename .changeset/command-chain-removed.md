---
"graph-eventstore": minor
---

`Command.make(name, { … })` is the only way to write a command (AE05, DR-68). No alias is kept (DR-15):

- `CommandRegistry.defineCommand` and its builder chain (`withInput`, `emits`, `require`, `query`, `queryById`, `uses`, `handler`, `handlerEffect`, `reply`, `retryOnConflict`, `limits`, `build`) are removed. Each maps onto a field of the definition object: `input`, `emits`, `requires`, `reads` (an event by its id is `Filter.tag(tag).only(id)`, its id an `Id.existing(tag)` input), `handle` (returning an Effect when it reads a service, which then joins what running the command needs), `reply`, `retryOnConflict`, `limits`; `advisory` names the reads and requirements left out of the conflict check. `CommandRegistry` keeps `add` and the types read from it (`InputOf`, `ErrorsOf`, `EmitsOf`, `ReplyOf`, …).
- `eventIdSchema` is removed from the root: `Id.existing(tag)` from a kit (`Model.kit(registry).Id.existing`) is the same schema. `liveEventNodeSchema` stays for now.
- `ReadDeclarationOptions`, `CombinedContext` and `RequirementErrors`, read only by the chain, are removed.
- A requirement of another domain is listed in `requires` like any other (R04): made from that domain's kit, it stays typed by that domain's registry.
