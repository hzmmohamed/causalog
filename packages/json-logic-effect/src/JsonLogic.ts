/**
 * The package's functions, under one namespace: `JsonLogic.matches`,
 * `JsonLogic.evaluate` and `JsonLogic.validate` in memory,
 * `JsonLogic.toPostgres` and `JsonLogic.toSqlite` to SQL, with
 * `JsonLogic.introspect` for the fields a compiler reads and
 * `JsonLogic.operators` for the operator set. The error classes and the
 * types sit beside it at the top level. Imported as
 * `import * as JsonLogic from "json-logic-effect/JsonLogic"`, a bundler
 * keeps only the functions called; the root's `JsonLogic` is the same
 * functions as one object.
 *
 * @module
 */

export { evaluate, matches, matchesUnsafe } from "./evaluator.js"
export { compileFragment, introspect, toPostgres, toSqlite } from "./jsonlogic-to-sql.js"
export { operators, validate } from "./operators.js"
