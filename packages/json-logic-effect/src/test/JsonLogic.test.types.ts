// Type tests for the package's names (#536, JL-2 and JL-3): the compilers
// take an options object with a required `column` and a `ReadonlyMap` of
// fields, and `toPostgres` keeps its typed overload. Each `@ts-expect-error`
// is a call the options refuse at compile time. Checked by `pnpm typecheck`.

import { Schema as S } from "effect"

import { JsonLogic } from "../index.js"

import type { FieldType, FieldTypeMap, SqlFragment, ToPostgresOptions, ToSqliteOptions } from "../index.js"

const Payload = S.Struct({ name: S.String, a: S.Struct({ b: S.Number }) })
type Payload = typeof Payload.Type

// `introspect` returns a `FieldTypeMap`, a `ReadonlyMap<string, FieldType>`.
const fields: FieldTypeMap = JsonLogic.introspect(Payload)
export const asReadonlyMap: ReadonlyMap<string, FieldType> = fields
// @ts-expect-error a FieldTypeMap is read-only: it has no `set`
fields.set("name", "string")
// What `introspect` itself returns, not annotated: read-only too.
const introspected = JsonLogic.introspect(Payload)
// @ts-expect-error `introspect` returns a read-only map: it has no `set`
introspected.set("name", "string")

const rule = { "==": [{ var: "name" }, "Ada"] } as const

// The options, and the fragments they compile to.
export const pg: SqlFragment = JsonLogic.toPostgres(rule, { fields, column: "payload" })
export const pgLiteral: SqlFragment = JsonLogic.toPostgres(rule, { fields, column: "payload", literalKeys: true })
export const sqlite: SqlFragment = JsonLogic.toSqlite(rule, { fields, column: "payload" })
export const pgOptions: ToPostgresOptions = { fields, column: "body", literalKeys: false }
export const sqliteOptions: ToSqliteOptions = { fields, column: "body" }

// `fields` takes any `ReadonlyMap`, not only the one `introspect` builds.
const declared: ReadonlyMap<string, FieldType> = new Map<string, FieldType>([["name", "string"]])
JsonLogic.toPostgres(rule, { fields: declared, column: "payload" })
JsonLogic.toSqlite(rule, { fields: declared, column: "payload" })

// Options without `column` are refused.
// @ts-expect-error `column` is required
JsonLogic.toPostgres(rule, { fields })
// @ts-expect-error `column` is required
JsonLogic.toPostgres(rule, { fields, literalKeys: true })
// @ts-expect-error `column` is required
JsonLogic.toSqlite(rule, { fields })

// The column passed by position, as before, is refused.
// @ts-expect-error the options are one object, not positional arguments
JsonLogic.toPostgres(rule, fields, "payload")
// @ts-expect-error the options are one object, not positional arguments
JsonLogic.toSqlite(rule, fields, "payload")

// A `fields` that is not a map is refused.
// @ts-expect-error `fields` is a ReadonlyMap, not a record
JsonLogic.toPostgres(rule, { fields: { name: "string" }, column: "payload" })
// @ts-expect-error `fields` is a ReadonlyMap, not an array of entries
JsonLogic.toSqlite(rule, { fields: [["name", "string"]], column: "payload" })

// `toSqlite` takes no `literalKeys`: SQLite binds every key.
// @ts-expect-error `literalKeys` is Postgres's option
JsonLogic.toSqlite(rule, { fields, column: "payload", literalKeys: true })

// `toPostgres` keeps its typed overload: a rule over `Payload` names its paths.
JsonLogic.toPostgres<Payload>({ "==": [{ var: "a.b" }, 2] }, { fields, column: "payload" })
// @ts-expect-error `a.c` is not a path of Payload
JsonLogic.toPostgres<Payload>({ "==": [{ var: "a.c" }, 2] }, { fields, column: "payload" })
// @ts-expect-error `nickname` is not a path of Payload
JsonLogic.toSqlite<Payload>({ "==": [{ var: "nickname" }, "Ada"] }, { fields, column: "payload" })
