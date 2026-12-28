/**
 * `@causalog/atom`: query and command atoms of `effect/reactivity`.
 * `Atoms.local(runtime)` holds the atoms of the in-process engine over the
 * store a runtime provides, and `Atoms.client(api, client)` those of a client
 * of an `Api`. Each has `.query(query, params)`, a query's live answer with
 * its position and `pendingLocal` (the same atom for equal parameters), and
 * `.command(command)`, which runs a command; the query atoms of the same
 * runtime or client read after its commit token.
 *
 * @module
 */
export * as Atoms from "./Atoms.js"
export type { Client } from "./Source.js"
