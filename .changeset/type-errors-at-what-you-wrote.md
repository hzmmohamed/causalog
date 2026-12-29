---
"causalog": minor
"@causalog/api": minor
"@causalog/sqlite": patch
---

Type errors aimed at what you wrote (#371).

- **A chain's readers are properties.** `chain.required` lists the input slots still to fill and `chain.defined`
  the named nodes, each as `{ name, tag }`. `getRequiredInputs()`, `getDefinedNodes()` and
  `hasUnsatisfiedInputs()` are gone.
- **One idiom for a chain's refusals.** A name used twice, a `compose` mapping key the other chain does not
  require, or a `concat` of unsatisfied chains is refused with a property whose name is the message and whose value
  is the name at fault (`{ readonly "node name already defined in this chain": "a" }`), as a command's refusals
  are. `ChainTypeError` leaves `causalog/store`.
- **A tag outside `emits` is refused at the `add` that writes it.** The chain `handle` gets takes only the
  command's `emits`. An event written as an object (`.add("m", { tag: "MemberRegistered", … })`) is refused on its
  `tag:` line, with the tag on the message's first line; one written as a callback (`.add((ctx) => ({ tag, … }))`)
  is refused at that callback, the tag named further down the message. A chain built outside the handler is still
  refused when `handle` returns it.
- **`Api.InputOf`, `Api.SuccessOf`, `Api.FailureOf`** (`@causalog/api`) name what a client sends a command and
  what it answers, by the command's definition: `Api.FailureOf<typeof LoanBook>` is its refusals and the surface's
  errors. A client call's types print their members, not the model.
- **An actor nothing provides is refused.** `Api.toWebHandler` over an `Api` whose commands read the actor, with
  no `Api.withAuthentication`, `Api.withRequestContext` or `Actor.layer`, does not compile, and the error names the
  commands and the ways to provide one. Served anyway, such a command answers 500; with `debug: true` its message
  names the command and the wrappers instead of `Service not found`.
- **`Pipeable`.** Queries, commands, requirements, filters (`Filter.tag`, `Filter.or`, `Filter.and`) and models
  have `.pipe(…)`, as Effect's values do (DR-87). Their keys, a filter's JSON and the registry's fingerprint do
  not change.

**Migrating:**

| Before | After |
|---|---|
| `chain.getRequiredInputs()` | `chain.required` |
| `chain.getDefinedNodes()` | `chain.defined` |
| `chain.hasUnsatisfiedInputs()` | `chain.required.length > 0` |
| `import type { ChainTypeError } from "causalog/store"` | nothing: read the error's message |
