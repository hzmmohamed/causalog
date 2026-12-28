/**
 * A query's sources as a template (`docs/architecture/query-language.md`
 * §3.5): `Query.make` calls the sources once with *slots*, one per
 * parameter, in place of the parameters' values, and keeps the filter
 * expression they return when they return one. The expression has a slot
 * wherever an id of a parameter goes, so its shape (tags, roles, anchors) is
 * read without parameters (`Footprint.of`, a command's footprint), and
 * {@link fill} puts the ids in.
 *
 * A slot stands only where an id goes (`tracesTo`, `tracesToAll`, `only`).
 * Reading it (a property, a spread of its fields, a string) throws, and a
 * slot placed anywhere else (a window's bound, a predicate's value) would
 * stay unfilled: either way the sources have no template, and are probed. A comparison (`===`, `typeof`, a test of
 * truth) reads nothing, so the slots cannot see it: the template is one
 * branch, and `Queries.shadow()` checks that the sources and the filled
 * template agree on every run.
 *
 * Not part of the public surface.
 *
 * @module
 */
import { isIdList } from "./FilterLeaves.js"

import type { SealedEventRegistry } from "./EventRegistry.js"
import type { FilterExpr, LineageEventFilter, LineageIds } from "./LineageEventFilter.js"

const SLOT: unique symbol = Symbol.for("causalog/SourceTemplate/slot")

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
export const slots = (_query: string, names: ReadonlyArray<string>): Readonly<Record<string, Slot>> =>
	Object.fromEntries(
		names.map((name) => [
			name,
			new Proxy(Object.create(null) as object, {
				has: (_, key) => key === SLOT,
				get: (_, key) => {
					if (key === SLOT) return name
					// The sources read the parameter's value: they have no template (`detect`).
					throw new Error(name)
				},
				// Listing or spreading its fields (`{ ...window }`) reads it too.
				ownKeys: () => {
					throw new Error(name)
				},
				getOwnPropertyDescriptor: () => {
					throw new Error(name)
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

/**
 * The template of `sources`: the expression they return when called with the
 * slots of `names`, or `undefined` when they throw (they read a parameter's
 * value), return no filter expression, or the parameters have no names.
 */
export const detect = <Reg extends SealedEventRegistry>(
	query: string,
	names: ReadonlyArray<string> | undefined,
	sources: (params: never) => unknown
): FilterExpr<Reg> | undefined => {
	try {
		const expr = names && (sources(slots(query, names) as never) as FilterExpr<Reg> | undefined)
		// Something else than a filter expression (a cast) is no template either, nor one with a slot that `fill`
		// would not fill (a window's bound, say).
		return expr?._tag === undefined || strays(expr) ? undefined : expr
	} catch {
		return undefined
	}
}

/** Whether `expr` holds a slot anywhere but where an id goes (a leaf's `ids`, a lineage entry's ids). */
const strays = (expr: FilterExpr<SealedEventRegistry>): boolean => {
	if (expr._tag !== "LineageEventFilter") return expr.filters.some(strays)
	const { ids: _ids, lineage, ...rest } = expr
	return (
		holdsSlot(rest) ||
		Object.values(lineage as Readonly<Record<string, LineageIds | undefined>>).some(
			(entry) => entry !== undefined && !isIdList(entry) && holdsSlot({ ...entry, ids: [] })
		)
	)
}

/** Whether a slot is in `value`, through arrays and plain objects. */
const holdsSlot = (value: unknown): boolean =>
	isSlot(value) ||
	(Array.isArray(value)
		? value.some(holdsSlot)
		: typeof value === "object" && value !== null && [Object.prototype, null].includes(Object.getPrototypeOf(value))
			? Object.values(value).some(holdsSlot)
			: false)

/**
 * Whether two filter expressions are the same data (the second a thunk: one that throws is not the same): their own fields, deeply,
 * in order, a field that is `undefined` read as absent. What the shadow read
 * compares the sources with the filled template by: `fill` keeps the
 * template's order of fields, which is the order `Filter` builds them in.
 */
export const sameFilter = (a: unknown, b: () => unknown): boolean => {
	try {
		return JSON.stringify(a) === JSON.stringify(b())
	} catch {
		return false
	}
}
