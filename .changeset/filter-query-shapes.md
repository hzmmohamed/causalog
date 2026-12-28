---
"causalog": minor
"@causalog/api": minor
"@causalog/atom": minor
"@causalog/testing": minor
"create-causalog": patch
---

Filter and query shapes (API G4d, #500).

- `causalog`: the kit's `Filter.tag` takes its tags as arguments, `Filter.tag("BookLoaned", "BookReturned")`, and
  nothing else: no array, no options. What the options said are narrowings now: `.where` takes, for each field, a
  value (equality, as before) or a comparison, `{ gt, gte, lt, lte, ne, in }` (several on one field all hold,
  compiled to the JSON Logic the stores already evaluate); `.wherePredicate(rule)` takes a JSON Logic rule (the
  `payload` option); `.within({ from, to })` narrows by a window on `occurredAt` (the `occurredAt` option), and two
  windows are their intersection. `where` and `wherePredicate` compose in either order. A query's answer says where
  it read up to as `answer.position` (was `frontier`), and `Queries.run`'s `upTo` and `after` take a commit token,
  anything with a position: an earlier answer, a command's or an append's result, or `{ position }`. The kit's
  `Query.describe` is `Query.toCypher`. A command's `advisory` is `unpinned`, and `Command.make` throws on an entry
  without a non-empty `reason`; its `limits` is `tuning` (`CommandLimits` is `CommandTuning` in
  `causalog/internal`). `Command.make` throws on the old keys, so a spread or a cast one is not ignored. The store
  contract's `advisory` (`CaptureOptions.advisory`, `ReadContext.advisory`, `AdvisoryRead`) keeps its name.
- `@causalog/api`: a query's answer travels as `{ value, position }`, on HTTP (the body of `POST /queries/<name>`),
  in Server-Sent Events (the data, and the `id:`, which is the position), over RPC and in the OpenAPI schema; a
  query's MCP tool answers the same. `causalog inspect --params` prints `position` where it printed `frontier`.
  Nothing else on the wire changes, and neither does the sync protocol.
- `@causalog/atom`: a query atom's value carries `position` (was `frontier`).
- `@causalog/testing`: the conformance suites and laws write the variadic `Filter.tag` and read `answer.position`.
- `create-causalog`: the template's `AGENTS.md` and getting-started code follow.

**Migrating:**

- `Filter.tag(["BookLoaned", "BookReturned"])` → `Filter.tag("BookLoaned", "BookReturned")`; an array held in a
  variable is spread: `Filter.tag(...tags)`.
- `Filter.tag("T", { payload: rule })` → `Filter.tag("T").wherePredicate(rule)`; `Filter.tag("T", { occurredAt:
  window })` → `Filter.tag("T").within(window)`. A `payload` rule that only compares fields can be
  `.where({ weight: { gt: 20 } })`.
- The type `Filter.TagOptions` is gone, with the options it typed: `.wherePredicate` takes the rule
  (`TypedRulesLogic` of the payload) and `.within` the window (`OccurredAtWindow`). `.where`'s argument is
  `Filter.WhereFields`, each field a value or a `Filter.Comparison`.
- `answer.frontier` → `answer.position`.
- `Queries.run(q, params, { upTo: position })` → `{ upTo: answer }` or `{ upTo: { position } }`.
- On the wire: a client that reads `frontier` from a query's answer (HTTP body, SSE data, RPC answer, MCP tool
  result) reads `position`. The SSE `id:` and the `after` and `from` parameters are positions as before.
- `Query.describe(q)` → `Query.toCypher(q)`.
- `Command.make(name, { advisory: { loans: { reason } } })` → `{ unpinned: { loans: { reason } } }`;
  `{ limits: { requirementConcurrency } }` → `{ tuning: { requirementConcurrency } }`; the type `CommandLimits` →
  `CommandTuning`.
