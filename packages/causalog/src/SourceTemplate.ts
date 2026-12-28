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
 * Anything else (reading a property, building a string, a payload predicate)
 * throws, and the sources then have no template: they depend on the
 * parameters' values and are probed. A comparison (`===`, `typeof`, a test of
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
export const slots = (query: string, names: ReadonlyArray<string>): Readonly<Record<string, Slot>> =>
	Object.fromEntries(
		names.map((name) => [
			name,
			new Proxy(Object.create(null) as object, {
				has: (_, key) => key === SLOT,
				get: (_, key) => {
					if (key === SLOT) return name
					throw new Error(
						`Query "${query}": its sources read the parameter "${name}" (${String(key)}), so they have no template and are probed`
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
	if (names === undefined) return undefined
	let expr: unknown
	try {
		expr = sources(slots(query, names) as never)
	} catch {
		return undefined
	}
	return isFilterExpr(expr) ? (expr as FilterExpr<Reg>) : undefined
}

const isFilterExpr = (value: unknown): boolean => {
	if (typeof value !== "object" || value === null) return false
	const tag = (value as { readonly _tag?: unknown })._tag
	if (tag === "LineageEventFilter") return true
	if (tag !== "FilterOr" && tag !== "FilterAnd") return false
	const filters = (value as { readonly filters?: unknown }).filters
	return Array.isArray(filters) && filters.every(isFilterExpr)
}

/**
 * Whether two filter expressions are the same data: their own fields, deeply,
 * a field that is `undefined` read as absent. What the shadow read compares
 * the sources with the filled template by.
 */
export const sameFilter = (a: unknown, b: unknown): boolean => {
	try {
		return canonical(a) === canonical(b)
	} catch {
		return false
	}
}

const canonical = (value: unknown): string =>
	JSON.stringify(value, (_, v: unknown) =>
		typeof v === "object" && v !== null && !Array.isArray(v) && typeof (v as { toJSON?: unknown }).toJSON !== "function"
			? Object.fromEntries(Object.keys(v).sort().map((key) => [key, (v as Record<string, unknown>)[key]]))
			: v
	) ?? "undefined"
