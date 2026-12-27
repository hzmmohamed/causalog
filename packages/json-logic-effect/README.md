# json-logic-effect

The predicate language of [causalog](../causalog#readme): a typed subset of
[JSONLogic](https://jsonlogic.com) (`and`, `or`, `!`, `==`, `===`, `!=`, `!==`, `>`, `>=`, `<`, `<=`, `in`,
`var`) with one semantics in three engines: `JsonLogic.matches` in memory, and `JsonLogic.toPostgres` and
`JsonLogic.toSqlite`, compilers to Postgres and SQLite `WHERE` clauses. A missing field equals `null`, a
comparison with `null` never matches, nothing is coerced, and strings order by code point (`docs/decisions` DR-02).

```sh
npm install json-logic-effect effect
```

Peer: `effect` (`^4.2.1`).

```ts example
import { Effect, Schema as S } from "effect"
import { JsonLogic } from "json-logic-effect"
import type { JsonLogicValue } from "json-logic-effect"

const Parcel = S.Struct({ hub: S.String, weight: S.Number })

/** Parcels over 20 kg at the Rotterdam hub. */
const heavyAtRotterdam: JsonLogicValue = {
	and: [{ "==": [{ var: "hub" }, "Rotterdam"] }, { ">": [{ var: "weight" }, 20] }],
}

// In memory: an Effect that fails with JsonLogicOperatorUnsupported or JsonLogicRuleMalformed.
export const matched = Effect.runSync(JsonLogic.matches(heavyAtRotterdam, { hub: "Rotterdam", weight: 25 }))

// To SQL: the payload's fields, and the column that holds it.
const fields = JsonLogic.introspect(Parcel)
export const postgres = JsonLogic.compileFragment(JsonLogic.toPostgres(heavyAtRotterdam, { fields, column: "payload" }), "pg")
// { sql: "(payload->>$1 = $2 AND (payload->>$3)::NUMERIC > $4)", params: ["hub", "Rotterdam", "weight", 20] }
export const sqlite = JsonLogic.compileFragment(JsonLogic.toSqlite(heavyAtRotterdam, { fields, column: "payload" }), "sqlite")
// { sql: "(json_extract(payload, ?) = ? AND json_extract(payload, ?) > ?)", params: ["$.hub", "Rotterdam", "$.weight", 20] }
```

The functions are under `JsonLogic`: `matches` and `matchesUnsafe` (the same, synchronous, throwing), `evaluate`
(a bare `{ var }` answers the field's value), `validate` (checks untyped input against `operators`), `introspect`,
`toPostgres` (with `literalKeys: true`, JSON keys are inlined so an expression index matches), `toSqlite` and
`compileFragment`. A rule typed `TypedRulesLogic<Payload>` names only the payload's paths, for the compilers. The
error classes (`JsonLogicOperatorUnsupported`, `JsonLogicRuleMalformed`,
`JsonLogicFieldUndeclared`) and the types sit beside it.

The same functions are the entry `json-logic-effect/JsonLogic`: `import * as JsonLogic from
"json-logic-effect/JsonLogic"` lets a bundler keep only the ones you call (a Worker that only matches rules leaves
the SQL compilers out), which the root's `JsonLogic` object cannot.

MIT — see [LICENSE](./LICENSE).
