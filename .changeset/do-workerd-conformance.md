---
"@causalog/do": minor
---

The store is tested inside `workerd` (C12): the conformance suite on SQLite-backed Durable Objects, and the Node shim
of `@causalog/do/testing` checked against workerd probe by probe. The shim now binds as workerd does:

- **A query of several statements takes bound values:** they bind to the last statement, and a statement before it
  that has a placeholder is refused (it refused any bound value in a query of several).
- **A boolean or an object binds as its text** (`true` is stored as `"true"`) and `undefined` as null; it refused
  them. A bigint is still refused.
