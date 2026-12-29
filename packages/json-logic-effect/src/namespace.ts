/**
 * The root's `JsonLogic` namespace: the same functions as the
 * `json-logic-effect/JsonLogic` entry (`JsonLogic.ts`), from a module of its
 * own, so the namespace object is built in the root entry alone and an
 * `import * as JsonLogic from "json-logic-effect/JsonLogic"` keeps only the
 * functions it calls.
 *
 * @since 0.1.0
 * @experimental
 */

export { evaluate, matches, matchesUnsafe } from "./evaluator.js"
export { compileFragment, introspect, toPostgres, toSqlite } from "./jsonlogic-to-sql.js"
export { operators, validate } from "./operators.js"
