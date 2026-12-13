/**
 * `@causalog/atom` (UI01): query and command atoms of `effect/reactivity`.
 * `QueryAtom.make(query, params, { source })` is a query's live answer with
 * its frontier, `pendingLocal` and `lastSyncedAt`; `CommandAtom.make(command,
 * { source })` runs a command, and the query atoms of the same source read
 * after its commit token.
 *
 * @module
 */
export * as QueryAtom from "./QueryAtom.js"
export * as CommandAtom from "./CommandAtom.js"
export type { Client } from "./Source.js"
