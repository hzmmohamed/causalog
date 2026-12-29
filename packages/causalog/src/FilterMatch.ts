import { DateTime, Predicate, Schema } from "effect"
import * as JsonLogic from "json-logic-effect/JsonLogic"

import { lineageConditions } from "./FilterLeaves.js"

import type { AnyRegistry } from "./EventRegistry.js"
import type { FilterExpr, LineageEventFilter, OccurredAtWindow } from "./LineageEventFilter.js"
import type { LineageCondition } from "./FilterLeaves.js"

/**
 * Compile a window once into a predicate over epoch millis.
 *
 * **Example** (A half-open window on `occurredAt`)
 *
 * ```ts
 * import { DateTime } from "effect"
 * import { windowContains } from "causalog/store/authoring"
 *
 * const december = windowContains({ from: DateTime.makeUnsafe("2026-12-01"), to: DateTime.makeUnsafe("2027-01-01") })
 *
 * export const inside = december(Date.parse("2026-12-14")) // true
 * export const end = december(Date.parse("2027-01-01")) // false: `to` is outside
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const windowContains = (
	window: OccurredAtWindow | undefined
): ((occurredAtMs: number) => boolean) => {
	const lo =
		window?.from === undefined ? Number.NEGATIVE_INFINITY : DateTime.toEpochMillis(window.from)
	const hi = window?.to === undefined ? Number.POSITIVE_INFINITY : DateTime.toEpochMillis(window.to)
	return (occurredAtMs) => occurredAtMs >= lo && occurredAtMs < hi
}

/**
 * A payload predicate threw while it was evaluated: a failure of the read,
 * never "no match". A defect: the predicate is one no filter builder makes
 * (`makeLineageEventFilter` refuses it), so the code that built it is wrong.
 * `predicate` is the rule, `cause` what it threw.
 *
 * @since 0.1.0
 * @public
 */
export class PredicateThrew extends Schema.TaggedError<PredicateThrew>()("PredicateThrew", {
	predicate: Schema.Unknown,
	cause: Schema.Unknown,
}) {
	override get message() {
		return `A payload predicate threw while it was evaluated: ${String(this.cause)}. Build the filter with makeLineageEventFilter, which refuses such a rule`
	}
}

/**
 * Does the encoded `payload` satisfy `predicate`? The in-memory engine of
 * the predicate semantics the SQL stores share (DR-02, `json-logic-effect`'s
 * `matchesUnsafe`). Throws {@link PredicateThrew} when the
 * predicate throws.
 *
 * **Example** (A payload against a JSON Logic rule)
 *
 * ```ts
 * import { matchesPayload } from "causalog/store/authoring"
 *
 * const rule = { "==": [{ var: "isbn" }, "978-0300078152"] }
 *
 * export const same = matchesPayload({ title: "Seeing Like a State", isbn: "978-0300078152" }, rule) // true
 * export const other = matchesPayload({ title: "Metis", isbn: "978-0000000000" }, rule) // false
 * export const any = matchesPayload({ title: "Metis" }, true) // true: `true` matches every payload
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const matchesPayload = (payload: unknown, predicate: unknown): boolean => {
	if (predicate === true) return true
	try {
		return JsonLogic.matchesUnsafe(predicate as never, payload)
	} catch (cause) {
		throw new PredicateThrew({ predicate, cause })
	}
}

/**
 * The minimum a store must know about an event to match it.
 *
 * @since 0.1.0
 * @experimental
 */
export interface MatchableEvent {
	/** The event's own id (a filter's `ids`). */
	readonly id: string
	readonly tag: string
	/** Epoch millis. */
	readonly occurredAt: number
	readonly payload: unknown
	/** Transitive ancestor ids (`flatIds` / `ancestors`). */
	readonly ancestors: ReadonlyArray<string>
	/**
	 * The event's materialised `backlink_paths`, for role paths (`via`).
	 * Absent where a store keeps none (an event the memory store holds
	 * without materialised paths): a role path then matches as path-free
	 * lineage, a superset.
	 */
	readonly backlinkPaths?: Readonly<Record<string, unknown>>
}

/** Is `id` reached from `paths` through the backlink keys `via`? Unions are keyed `[Tag]` in between. */
const reachedThrough = (
	paths: Readonly<Record<string, unknown>>,
	via: ReadonlyArray<string>,
	id: string
): boolean => {
	let node: unknown = paths
	for (const key of via) {
		if (!Predicate.isObject(node)) return false
		let next: unknown = (node as Record<string, unknown>)[key]
		if (Predicate.isObject(next) && !("_id" in next)) {
			const members = Object.keys(next).filter((k) => k.startsWith("["))
			next = members.length === 1 ? (next as Record<string, unknown>)[members[0]] : undefined
		}
		node = next
	}
	return Predicate.isObject(node) && (node as { _id?: unknown })._id === id
}

interface CompiledLeaf {
	readonly _tag: "Leaf"
	readonly tag: string
	readonly inWindow: (occurredAtMs: number) => boolean
	/** The filter's `ids`, as a set; none when it names no ids (any id). */
	readonly ids: ReadonlySet<string> | undefined
	readonly lineage: ReadonlyArray<LineageCondition>
	readonly predicate: unknown
}

type Compiled =
	| CompiledLeaf
	| { readonly _tag: "Or" | "And"; readonly parts: ReadonlyArray<Compiled> }

const compile = (expr: FilterExpr<AnyRegistry, string>): Compiled =>
	expr._tag === "LineageEventFilter"
		? compileLeaf(expr)
		: { _tag: expr._tag === "FilterOr" ? "Or" : "And", parts: expr.filters.map(compile) }

const compileLeaf = (f: LineageEventFilter<AnyRegistry, string>): CompiledLeaf => ({
	_tag: "Leaf",
	tag: f.eventTag,
	inWindow: windowContains(f.occurredAt),
	ids: f.ids === undefined ? undefined : new Set(f.ids),
	lineage: lineageConditions(f.lineage as never),
	predicate: f.payloadPredicate,
})

const lineageHolds = (leaf: CompiledLeaf, event: Omit<MatchableEvent, "payload">): boolean =>
	leaf.lineage.every(
		(c) =>
			event.ancestors.includes(c.id) &&
			(c.via === undefined ||
				event.backlinkPaths === undefined ||
				reachedThrough(event.backlinkPaths, c.via, c.id))
	)

/** A leaf on everything but the payload. */
const leafAdmits = (leaf: CompiledLeaf, event: Omit<MatchableEvent, "payload">): boolean =>
	leaf.tag === event.tag &&
	leaf.inWindow(event.occurredAt) &&
	(leaf.ids === undefined || leaf.ids.has(event.id)) &&
	lineageHolds(leaf, event)

const evaluate = (
	node: Compiled,
	event: Omit<MatchableEvent, "payload">,
	payloadOk: (leaf: CompiledLeaf) => boolean
): boolean => {
	switch (node._tag) {
		case "Leaf":
			return leafAdmits(node, event) && payloadOk(node)
		case "Or":
			return node.parts.some((p) => evaluate(p, event, payloadOk))
		case "And":
			return node.parts.every((p) => evaluate(p, event, payloadOk))
	}
}

/**
 * The reference semantics of a filter expression, shared by every store
 * (contract rule 3).
 *
 * - a leaf matches on its own tag, window, ids, payload predicate and
 *   lineage: every id under `lineage` must be an ancestor (several ids
 *   under one key mean all of them), reached through the leaf's role path
 *   (`via`) when it names one;
 * - `or` matches when any part does, `and` when every part does; lineage is
 *   never pooled across leaves.
 *
 * A predicate that throws is a failure: `matches` throws
 * {@link PredicateThrew}. `matcher.admitsWithoutPayload` answers
 * with every payload predicate taken as true, so a store can skip payload
 * reads for events no leaf could accept (with no `not`, it is a superset).
 *
 * **Example** (A filter evaluated in memory)
 *
 * ```ts
 * import { filterMatcher } from "causalog/store/authoring"
 * import { Filter } from "./library.js"
 *
 * const matches = filterMatcher(Filter.tag("BookAdded").where({ isbn: "978-0300078152" }))
 *
 * const event = { id: "bciqbook", tag: "BookAdded", occurredAt: 0, ancestors: [], payload: { isbn: "978-0300078152" } }
 *
 * export const match = matches(event) // true
 * export const other = matches({ ...event, payload: { isbn: "978-0000000000" } }) // false
 * export const unread = matches.admitsWithoutPayload({ ...event, tag: "BookLoaned" }) // false: no need to read its payload
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const filterMatcher = <Reg extends AnyRegistry>(expr: FilterExpr<Reg>) => {
	const compiled = compile(expr as FilterExpr<AnyRegistry, string>)

	const admitsWithoutPayload = (event: Omit<MatchableEvent, "payload">): boolean =>
		evaluate(compiled, event, () => true)

	const matches = (event: MatchableEvent): boolean =>
		evaluate(compiled, event, (leaf) => matchesPayload(event.payload, leaf.predicate))

	return Object.assign(matches, { admitsWithoutPayload })
}

/**
 * A predicate on stored events built from a filter, with `admitsWithoutPayload` to judge an event before its payload is
 * read.
 *
 * @since 0.1.0
 * @experimental
 */
export type FilterMatcher = ReturnType<typeof filterMatcher>
