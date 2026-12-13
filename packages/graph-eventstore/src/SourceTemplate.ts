/**
 * Sources as templates (QL05, `docs/architecture/query-language.md` §3.5): a
 * query's sources written once over *slots*, one per parameter, instead of
 * over parameter values. `Query.make` calls the template once with the slots
 * and keeps the filter expression it returns; the expression has a slot
 * wherever an id of a parameter goes, so its shape (tags, roles, anchors) is
 * read without parameters, and `sources(params)` is the expression with each
 * slot filled in.
 *
 * A slot stands only where an id goes (`tracesTo`, `only`). Anything else
 * (reading a property, comparing, building a string, a payload predicate)
 * throws at definition: the sources then depend on the parameters' values,
 * and the function form is the one to write.
 *
 * Not part of the public surface.
 *
 * @module
 */
import { isIdList } from "./FilterLeaves.js"

import type { SealedEventRegistry } from "./EventRegistry.js"
import type { FilterExpr, LineageEventFilter, LineageIds } from "./LineageEventFilter.js"

const SLOT: unique symbol = Symbol.for("graph-eventstore/SourceTemplate/slot")

/** A parameter's place in a template: an opaque value standing for its id(s). */
export interface Slot {
	readonly [SLOT]: string
}

/** Is `value` a slot? */
export const isSlot = (value: unknown): value is Slot =>
	typeof value === "object" && value !== null && SLOT in value

/** The parameter a slot stands for. */
export const slotName = (slot: Slot): string => slot[SLOT]

/**
 * The slots of a query's parameters, by name: values that refuse every use
 * but being placed in a filter where an id goes.
 */
export const slots = (query: string, names: ReadonlyArray<string>): Readonly<Record<string, Slot>> =>
	Object.fromEntries(
		names.map((name) => [
			name,
			new Proxy(Object.create(null) as object, {
				has: (_, key) => key === SLOT,
				get: (_, key) => {
					if (key === SLOT) return name
					throw new Error(
						`Query "${query}": the template reads its parameter "${name}" (${String(key)}); a template places a parameter where an id goes (tracesTo, only) and nothing else. Write sources as a function of the parameters instead`
					)
				},
			}) as Slot,
		])
	)

/** The parameter names `expr` holds slots for, sorted. */
export const slotNames = (expr: FilterExpr<SealedEventRegistry>): ReadonlyArray<string> => {
	const names = new Set<string>()
	const visit = (e: FilterExpr<SealedEventRegistry>): void => {
		if (e._tag !== "LineageEventFilter") return e.filters.forEach(visit)
		for (const id of [...lineageIdsOf(e), ...(e.ids ?? [])]) if (isSlot(id)) names.add(slotName(id))
	}
	visit(expr)
	return [...names].sort()
}

const lineageIdsOf = (leaf: LineageEventFilter<SealedEventRegistry>): ReadonlyArray<unknown> =>
	Object.values(leaf.lineage as Readonly<Record<string, LineageIds | undefined>>).flatMap((entry) =>
		entry === undefined ? [] : isIdList(entry) ? entry : entry.ids
	)

/**
 * The template with each slot filled in from `params`: an id, or each of an
 * array of ids. The result has the shape of the template, and the fields a
 * filter the function form returns would have.
 */
export const fill = <Reg extends SealedEventRegistry>(
	query: string,
	template: FilterExpr<Reg>,
	params: unknown
): FilterExpr<Reg> => {
	const values = (params ?? {}) as Readonly<Record<string, unknown>>
	const ids = (list: ReadonlyArray<unknown>): ReadonlyArray<string> =>
		list.flatMap((id) => {
			if (!isSlot(id)) return [id as string]
			const value = values[slotName(id)]
			if (typeof value === "string") return [value]
			if (Array.isArray(value)) return value as ReadonlyArray<string>
			throw new Error(`Query "${query}": parameter "${slotName(id)}" is not an id or a list of ids`)
		})
	const visit = (expr: FilterExpr<Reg>): FilterExpr<Reg> => {
		if (expr._tag !== "LineageEventFilter") return { ...expr, filters: expr.filters.map(visit) } as never
		const lineage = Object.fromEntries(
			Object.entries(expr.lineage as Readonly<Record<string, LineageIds | undefined>>).map(([tag, entry]) => [
				tag,
				entry === undefined ? entry : isIdList(entry) ? ids(entry) : { ...entry, ids: ids(entry.ids) },
			])
		)
		return {
			...expr,
			lineage,
			...(expr.ids === undefined ? {} : { ids: ids(expr.ids) }),
		} as never
	}
	return visit(template)
}
