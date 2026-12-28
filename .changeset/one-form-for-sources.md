---
"causalog": minor
"@causalog/testing": minor
---

One form for a query's sources, for several ancestors, and for a `requires` list (#503: QR-2, FL-3, CM-8; QR-3's bound was already enforced).

- **Sources are a function, and the template is detected.** `Query.make` calls `sources` once with a stand-in for each parameter. Sources that place a parameter only where an id goes (`tracesTo`, `tracesToAll`, `only`) give the query its `template`, so `Footprint.of`, `Model.make`, the deployment lock and `Rules` read its shape without probing; sources that read a parameter's value (`book.length`, `.where({ title })`) or pass it anywhere else (`.within({ from: since })`) have none and are probed, as before. Sources should not read the clock: the template holds the time the query was made. A run always calls the function. Under `Queries.shadow()`, each `Queries.run` of a query with a template checks the function's filter against the filled template and dies naming the query when they differ (sources that branch with `===`, `typeof` or a test of truth). The `{ template: (p) => … }` form is refused with an error that names `sources`.
- **`tracesToAll(ids, path)`** selects the events that trace to every one of the ids, beside `tracesToAny(ids, path)` (one of them). `tracesTo` takes one id: an array is a type error, and a cast one throws, naming the two. A query's array parameter goes in `tracesToAll`. The leaf, the wire and the stored filters are the same as `tracesTo` of an array built before.
- **A `requires` list that branches on the input is refused when the command is defined.** `Command.make` reads the list with two more stand-ins (every field `true`, then `undefined`), and throws naming the command and both lists when they differ (`input.urgent ? [A] : [B]`). A branch they cannot see (`input.count > 2`) still dies at run time (DR-69).
- **`@causalog/testing`:** `Rules.lint` and `Rules.check` count a command read from its queries' templates as one whose reads are known: its lint finding is `probed: true`, and the cone of influence uses its reads instead of every tag.

**Migrating:**

1. `sources: { template: (p) => F(p.x) }` becomes `sources: ({ x }) => F(x)`.
2. `.tracesTo([a, b], path)` becomes `.tracesToAll([a, b], path)`; `.tracesTo(ids, path)` over an array parameter becomes `.tracesToAll(ids, path)`.
3. A `requires` that picks its requirements by an input field (`input.urgent ? [A] : [B]`) lists each of them, and passes that field on: a requirement's parameters are its query's, so add the field (`urgent: S.Boolean`) to the `params` of the query each requirement is over, and let each requirement's `holds` answer for it (hold when it does not apply).
