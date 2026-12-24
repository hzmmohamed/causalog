/**
 * The effect-qb modules the package's root reaches, without importing
 * effect-qb. effect-qb is an optional peer: `@causalog/projection-postgres`
 * and `@causalog/projection-hosting` load and run without it.
 *
 * - {@link loadTable} imports `QbTable.ts` on first use. The builder keeps an
 *   effect-qb table as a `QbTable` declaration item, and `Declaration.declare`
 *   reads its model through this, inside the declaration's effect.
 * - {@link statements} returns the effect-qb statement renderers
 *   (`QbStatements.ts`) once that module has loaded; it registers itself on
 *   load, and `QbTable.ts` imports it. A model read from an effect-qb table
 *   therefore always finds them. Until then, the upsert and the delete keep the
 *   string renderer, which writes statements with the same meaning.
 *
 * @internal
 */
import { Effect } from "effect"
import type * as QbStatements from "./QbStatements.js"
import type * as QbTable from "./QbTable.js"

/** The `QbTable` module, imported once per process on first use. */
export const loadTable: Effect.Effect<typeof QbTable> = Effect.runSync(
	Effect.cached(Effect.promise(() => import("./QbTable.js")))
)

/** What `QbStatements.ts` registers: the renderers `Upsert.ts` and `Delete.ts` call. */
export interface Statements {
	readonly supports: typeof QbStatements.supports
	readonly tombstonedUpsert: typeof QbStatements.tombstonedUpsert
	readonly tombstonedDelete: typeof QbStatements.tombstonedDelete
}

let registered: Statements | undefined

/** Called by `QbStatements.ts` when it loads. */
export const register = (renderers: Statements): void => {
	registered = renderers
}

/** The effect-qb statement renderers, if `QbStatements.ts` has loaded. */
export const statements = (): Statements | undefined => registered

/** effect-qb's table type id: a registered symbol, so reading it loads nothing. */
const TableTypeId = Symbol.for("effect-qb/Table")

/** The name of an effect-qb table, read without loading effect-qb. */
export const tableName = (table: object): string =>
	(Reflect.get(table, TableTypeId) as { readonly name: string }).name
