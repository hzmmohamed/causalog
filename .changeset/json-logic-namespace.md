---
"json-logic-effect": minor
"causalog": patch
"@causalog/postgres": patch
"@causalog/sqlite": patch
---

`json-logic-effect`'s functions are one `JsonLogic` namespace, with no name prefix (JL-2), and its SQL compilers take an options object with a required `column` (JL-3). The error classes and the types stay at the top level, beside it.

- `jsonLogicToPostgresWhere(rule, fields, column?, { literalKeys })` is `JsonLogic.toPostgres(rule, { fields, column, literalKeys })`, and `jsonLogicToSqliteWhere(rule, fields, column?)` is `JsonLogic.toSqlite(rule, { fields, column })`. `column` has no default any more (it was `"data"` for Postgres and `"payload"` for SQLite). Their options are the types `ToPostgresOptions` and `ToSqliteOptions`; `PostgresWhereOptions` is gone.
- `introspectSchema` is `JsonLogic.introspect`, and `FieldTypeMap` is a `ReadonlyMap<string, FieldType>`: `fields` takes any read-only map.
- `evaluateJsonLogic` is `JsonLogic.evaluate`, `validateJsonLogic` is `JsonLogic.validate`, `SUPPORTED_OPERATORS` is `JsonLogic.operators`, and `matches`, `matchesUnsafe` and `compileFragment` are `JsonLogic.matches`, `JsonLogic.matchesUnsafe` and `JsonLogic.compileFragment`. `matchesJsonLogic` is gone: `JsonLogic.matchesUnsafe` is the same check.
- The same functions are a new entry, `json-logic-effect/JsonLogic`: `import * as JsonLogic from "json-logic-effect/JsonLogic"` lets a bundler keep only the functions called, which the root's namespace object cannot.
- `causalog`, `@causalog/postgres` and `@causalog/sqlite` import `* as JsonLogic` from that entry, so the core's Worker bundle leaves the SQL compilers out; their behaviour is unchanged.

**Migrating:**

```text
import { jsonLogicToPostgresWhere, introspectSchema } from "json-logic-effect"
jsonLogicToPostgresWhere(rule, introspectSchema(Payload), "payload", { literalKeys: true })
```

becomes

```text
import { JsonLogic } from "json-logic-effect"
JsonLogic.toPostgres(rule, { fields: JsonLogic.introspect(Payload), column: "payload", literalKeys: true })
```
