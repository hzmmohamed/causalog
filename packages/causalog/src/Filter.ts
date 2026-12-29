/**
 * Filter combinators (contract rule 3): filters combine only through `or` and
 * `and`, never through an implicit list. Each leaf is evaluated on its own
 * (tag, window, ids, predicate, lineage); `filterMatcher` is the reference
 * semantics. There is no `not` (DR-01).
 *
 * A leaf reads as a sentence: the tag, then what narrows it.
 *
 *     Filter.or(
 *       Filter.tag("TaskAssigned").tracesTo(project, { via: "task.project" }),
 *       Filter.tag("TaskClosed").where({ reason: "duplicate" }),
 *     )
 *
 * (`Filter.tag` here is the kit's, `Model.kit(registry).Filter`; the free
 * function takes the registry first.)
 *
 * @since 0.1.0
 * @public
 */
import { DateTime, Pipeable } from "effect"

import { backlinkTargets } from "./EventRegistry.js"
import { makeLineageEventFilter } from "./LineageEventFilter.js"
import { isSlot } from "./SourceTemplate.js"

import type { OptionalBacklink, AnyRegistry } from "./EventRegistry.js"
import type { DistributedEventId, EventId } from "./GraphNode.js"
import type {
	FilterAnd,
	FilterExpr,
	FilterOr,
	LineageIds,
	OccurredAtWindow,
	RegistryOfFilter,
	TagsOfFilter,
} from "./LineageEventFilter.js"
import type { Schema } from "effect"
import type { TypedRulesLogic } from "json-logic-effect"

const tagsOf = (filters: ReadonlyArray<FilterExpr<AnyRegistry, string>>) =>
	Array.from(
		new Set(filters.flatMap((f) => (f._tag === "LineageEventFilter" ? [f.eventTag] : f.eventTags)))
	)

/**
 * Any of the parts: an event matches when it matches at least one.
 *
 * @since 0.1.0
 * @public
 */
export const or = <const Fs extends ReadonlyArray<FilterExpr<AnyRegistry, string>>>(
	...filters: Fs
): FilterOr<RegistryOfFilter<Fs[number]>, TagsOfFilter<Fs[number]>> & Pipeable.Pipeable =>
	// `pipe` on the prototype: the filter's own fields stay its data (its JSON, its key).
	Object.assign(Object.create(Pipeable.Prototype) as object, {
		_tag: "FilterOr",
		filters,
		eventTags: tagsOf(filters),
	}) as never

/**
 * Every part at once: an event matches when it matches each.
 *
 * @since 0.1.0
 * @public
 */
export const and = <const Fs extends ReadonlyArray<FilterExpr<AnyRegistry, string>>>(
	...filters: Fs
): FilterAnd<RegistryOfFilter<Fs[number]>, TagsOfFilter<Fs[number]>> & Pipeable.Pipeable =>
	Object.assign(Object.create(Pipeable.Prototype) as object, {
		_tag: "FilterAnd",
		filters,
		eventTags: tagsOf(filters),
	}) as never

type Tags<Reg extends AnyRegistry> = keyof Reg["events"] & string

/** The tag(s) one backlink definition points at: a tag, a union's members, or an optional backlink's target. */
type BacklinkTagsOf<B> =
	B extends OptionalBacklink<infer T> ? T : B extends ReadonlyArray<infer M> ? M : B

/**
 * The role paths (`"assignment.package"`) from an event tagged `Tag` to an
 * ancestor tagged `Target`: the backlink keys, dot-separated, to depth 6
 * (as `PathBuilder`). A path through a union backlink counts when one of its
 * members leads on. What `Filter.tag(…).tracesTo(id, { via })` takes.
 *
 * @since 0.1.0
 * @public
 */
export type PathsTo<
	Events extends Record<
		string,
		{
			backlinks: Record<string, string | readonly string[] | OptionalBacklink<string>>
		}
	>,
	Tag extends keyof Events,
	Target extends string,
	Depth extends ReadonlyArray<0> = [],
> = Depth["length"] extends 6
	? never
	: {
			[K in keyof Events[Tag]["backlinks"] & string]: BacklinkTagsOf<
				Events[Tag]["backlinks"][K]
			> extends infer Next
				? Next extends string
					?
							| (Next extends Target ? K : never)
							| (Next extends keyof Events
									? `${K}.${PathsTo<Events, Next, Target, [...Depth, 0]>}`
									: never)
					: never
				: never
		}[keyof Events[Tag]["backlinks"] & string]

/**
 * The role paths from every one of `Tags` to `Target` (a path a filter over
 * several tags names must lead there from each of them).
 */
type CommonPathsTo<Reg extends AnyRegistry, From extends Tags<Reg>, Target extends string> = (
	From extends string ? (path: PathsTo<Reg["events"], From, Target>) => void : never
) extends (path: infer Common) => void
	? Common & string
	: never

/** `Target` when every one of `From` reaches it by some backlink path (depth 6), else `never`. */
type ReachableFromEach<Reg extends AnyRegistry, From extends Tags<Reg>, Target extends string> =
	false extends (From extends string ? ([PathsTo<Reg["events"], From, Target>] extends [never] ? false : true) : never)
		? never
		: Target

/**
 * A comparison on one field of the encoded payload, for `.where`: each operator
 * given must hold (JSON Logic `>`, `>=`, `<`, `<=`, `!=` and `in`).
 *
 *     Filter.tag("PackageRegistered").where({ weight: { gt: 20 } })
 *     Filter.tag("PackageRegistered").where({ weight: { gte: 2, lt: 10 }, ref: { in: ["P-1", "P-2"] } })
 *
 * @since 0.1.0
 * @public
 */
export interface Comparison<V> {
	readonly gt?: V
	readonly gte?: V
	readonly lt?: V
	readonly lte?: V
	readonly ne?: V
	readonly in?: ReadonlyArray<V>
}

/**
 * What `.where` takes: for each field of the encoded payload, a value (equality) or a {@link Comparison}.
 *
 * @since 0.1.0
 * @public
 */
export type WhereFields<Payload> = {
	readonly [K in keyof Payload]?: Payload[K] | Comparison<Payload[K]>
}

/**
 * The narrowings of a filter `Filter.tag` made, each returning a new filter
 * (the filter itself is data: `lineage`, `ids`, `payloadPredicate`).
 *
 * @since 0.1.0
 * @public
 */
export interface TagNarrowing<Reg extends AnyRegistry, Tag extends Tags<Reg>> extends Pipeable.Pipeable {
	/**
	 * Only the events that trace to `ancestor`, one id. The ancestor's tag is
	 * the id's own. `via` is the role path from the filter's tag to it,
	 * completed and checked against the registry: a path that does not lead
	 * there does not compile. `{ anyRole: "Tag" }` is path-free lineage
	 * (DR-06): the ancestor through any backlink path.
	 *
	 *     Filter.tag("PackageScanned").tracesTo(pkg, { via: "assignment.package" })
	 *     Filter.tag("TaskDone").tracesTo(account, { anyRole: "AccountOpened" })
	 *
	 * Calls compose: every lineage named must hold. Several ancestors are
	 * `tracesToAll` (every one) or `tracesToAny` (one of them); an array given
	 * here is refused.
	 */
	readonly tracesTo: <const Target extends Tags<Reg>>(
		ancestor: EventId<Target>,
		path:
			| { readonly via: CommonPathsTo<Reg, Tag, Target> }
			| { readonly anyRole: ReachableFromEach<Reg, Tag, Target> }
	) => TagFilter<Reg, Tag>
	/**
	 * Only the events that trace to every one of `ancestors`, through the path
	 * given (as `tracesTo`'s): one leaf whose lineage holds all the ids. A
	 * query's array parameter goes here, and its template keeps the parameter.
	 *
	 *     Filter.tag("PackageScanned").tracesToAll([depotA, depotB], { anyRole: "DepotOpened" })
	 *
	 * Calls compose with every other narrowing: each lineage named must hold.
	 */
	readonly tracesToAll: <const Target extends Tags<Reg>>(
		ancestors: ReadonlyArray<EventId<Target>>,
		path:
			| { readonly via: CommonPathsTo<Reg, Tag, Target> }
			| { readonly anyRole: ReachableFromEach<Reg, Tag, Target> }
	) => TagFilter<Reg, Tag>
	/**
	 * Only the events that trace to at least one of `ancestors`, through the
	 * path given (as `tracesTo`'s). It is `Filter.or` of one `tracesTo` leaf
	 * per id, and is built as that `or` (contract rule 3): every store reads it
	 * as it reads the `or`, and a context read through it conflicts with an
	 * append under one of the ids, not under another. No ids: no event.
	 *
	 *     Filter.tag("CaseOpened").tracesToAny([depotA, depotB], { via: "depot" })
	 *
	 * Calls compose with every other narrowing: each lineage named must hold,
	 * and of each `tracesToAny`, one of its ids. A query whose sources pass it
	 * a parameter has no template: it is probed.
	 */
	readonly tracesToAny: <const Target extends Tags<Reg>>(
		ancestors: ReadonlyArray<EventId<Target>>,
		path:
			| { readonly via: CommonPathsTo<Reg, Tag, Target> }
			| { readonly anyRole: ReachableFromEach<Reg, Tag, Target> }
	) => TagFilter<Reg, Tag>
	/** Only these events of the tag, by their own ids (`LineageEventFilter.ids`). */
	readonly only: (...ids: ReadonlyArray<DistributedEventId<Tag>>) => TagFilter<Reg, Tag>
	/**
	 * Only the events whose encoded payload has these values: each field a
	 * value (JSON Logic `==`) or a comparison (`{ gt: 20 }`, `{ in: [a, b] }`;
	 * several operators on one field all hold). Every field at once.
	 *
	 *     Filter.tag("PackageRegistered").where({ ref: "P-1", weight: { lte: 5 } })
	 *
	 * Calls compose with `wherePredicate`: every predicate given holds.
	 */
	readonly where: (
		fields: WhereFields<Schema.Codec.Encoded<Reg["events"][Tag]["payload"]>>
	) => TagFilter<Reg, Tag>
	/**
	 * Only the events whose encoded payload satisfies this JSON Logic rule, for
	 * what `.where` does not say (an `or` of two fields, say):
	 * `{ or: [{ ">": [{ var: "weight" }, 20] }, { "==": [{ var: "ref" }, "P-1"] }] }`.
	 * Calls compose with `where`, in either order: every predicate given holds.
	 */
	readonly wherePredicate: (
		rule: TypedRulesLogic<Schema.Codec.Encoded<Reg["events"][Tag]["payload"]>>
	) => TagFilter<Reg, Tag>
	/**
	 * Only the events whose `occurredAt` falls in this window
	 * (`LineageEventFilter.occurredAt`). Calls compose: two windows are their
	 * intersection, the later `from` and the earlier `to`.
	 */
	readonly within: (window: OccurredAtWindow) => TagFilter<Reg, Tag>
}

/**
 * A filter `Filter.tag` made: a filter expression that can still be narrowed.
 *
 * @since 0.1.0
 * @public
 */
export type TagFilter<Reg extends AnyRegistry, Tag extends Tags<Reg>> = FilterExpr<Reg, Tag> &
	TagNarrowing<Reg, Tag>

/** One lineage a filter names, before it is keyed by the ancestor's tag for each leaf. */
type LineageStep =
	| { readonly ids: ReadonlyArray<string>; readonly via: string }
	| { readonly ids: ReadonlyArray<string>; readonly anyRole: string }

/** How a `Filter.tag` filter was made: rebuilt on each narrowing. */
interface Recipe {
	readonly registry: AnyRegistry
	readonly tags: ReadonlyArray<string>
	readonly payload?: unknown
	readonly occurredAt?: OccurredAtWindow
	readonly ids?: ReadonlyArray<string>
	readonly lineage: ReadonlyArray<LineageStep>
	/** Each `tracesToAny`: one of its ids (a step per id), with the path. */
	readonly anyOf: ReadonlyArray<ReadonlyArray<LineageStep>>
}

const recipes = new WeakMap<object, Recipe>()

const recipeOf = (filter: object): Recipe => {
	const recipe = recipes.get(filter)
	if (recipe === undefined)
		throw new Error("Filter: narrow a filter Filter.tag made, not a copy of one")
	return recipe
}

/**
 * The tags a role path from `tag` ends at: one, or a union's members (the
 * ancestor is whichever the backlink names). Throws when it ends nowhere.
 */
const pathEnds = (registry: AnyRegistry, tag: string, via: string): ReadonlyArray<string> => {
	let current: ReadonlyArray<string> = [tag]
	for (const key of via.split(".")) {
		const before = current
		current = [
			...new Set(current.flatMap((t) => backlinkTargets(registry.events[t]?.backlinks[key]))),
		]
		if (current.length === 0) {
			const keys = [...new Set(before.flatMap((t) => Object.keys(registry.events[t]?.backlinks ?? {})))]
			throw new Error(
				`Filter on ${tag}: the backlink path "${via}" does not lead anywhere ("${key}" is not a backlink of ${before.join(" or ")}; ${
					keys.length === 0 ? "it has no backlinks" : `its backlinks are ${keys.map((k) => `"${k}"`).join(", ")}`
				})`
			)
		}
	}
	return current
}

/** A leaf's lineage record from the steps: keyed by the ancestor's tag, ids of one path merged. */
const lineageFor = (
	registry: AnyRegistry,
	tag: string,
	steps: ReadonlyArray<LineageStep>
): Record<string, LineageIds> => {
	const record: Record<string, LineageIds> = {}
	const pathOf: Record<string, string> = {}
	for (const step of steps) {
		// A path that ends at a union names the ancestor under each member: the
		// same condition each time, so the read is the same; the footprint
		// pins every member.
		const [targets, path] =
			"via" in step ? [pathEnds(registry, tag, step.via), step.via] : [[step.anyRole], "(any role)"]
		for (const target of targets) {
			const before = record[target]
			if (before !== undefined && pathOf[target] !== path)
				throw new Error(
					`Filter on ${tag}: ${target} is named through two different paths; write Filter.and of two filters, one per path`
				)
			const ids = [...(before === undefined ? [] : (before as { readonly ids: ReadonlyArray<string> }).ids), ...step.ids]
			record[target] = "via" in step ? { ids, via: step.via } : { ids, anyRole: true }
			pathOf[target] = path
		}
	}
	return record
}

/** One lineage step: these ids through `tracesTo`'s path argument. */
const stepOf = (
	ids: ReadonlyArray<string>,
	path: { readonly via: unknown } | { readonly anyRole: unknown }
): LineageStep =>
	"via" in path ? { ids, via: path.via as string } : { ids, anyRole: path.anyRole as string }

/**
 * The lineages of a recipe's leaves: its own steps, with one step of each
 * `tracesToAny` (every choice of one id per call). None when a call has no ids.
 */
const lineageChoices = (recipe: Recipe): ReadonlyArray<ReadonlyArray<LineageStep>> =>
	recipe.anyOf.reduce<ReadonlyArray<ReadonlyArray<LineageStep>>>(
		(choices, steps) => choices.flatMap((choice) => steps.map((step) => [...choice, step])),
		[recipe.lineage]
	)

const narrowing: TagNarrowing<AnyRegistry, string> = {
	pipe() {
		return Pipeable.pipeArguments(this, arguments)
	},
	tracesTo(this: object, ancestor, path) {
		// The type takes one id; a cast array is refused, not read as "all of them".
		if (Array.isArray(ancestor)) throw new Error("Filter: tracesTo takes one id; several are tracesToAll or tracesToAny")
		return narrowing.tracesToAll.call(this, [ancestor], path as never)
	},
	tracesToAll(this: object, ancestors, path) {
		const recipe = recipeOf(this)
		// A template's slot (`SourceTemplate.ts`) stands for the parameter's ids, filled in on each run.
		const ids = isSlot(ancestors) ? [ancestors as unknown as string] : [...ancestors]
		return build({ ...recipe, lineage: [...recipe.lineage, stepOf(ids, path)] }) as never
	},
	tracesToAny(this: object, ancestors, path) {
		const recipe = recipeOf(this)
		// A slot filled with several ids would read as "all of them" in one leaf.
		const ids: ReadonlyArray<unknown> = isSlot(ancestors) ? [ancestors] : [...ancestors]
		if (ids.some(isSlot))
			// The query's sources then have no template, and are probed.
			throw new Error("Filter: tracesToAny takes ids")
		const steps = (ids as ReadonlyArray<string>).map((id) => stepOf([id], path))
		return build({ ...recipe, anyOf: [...recipe.anyOf, steps] }) as never
	},
	only(this: object, ...ids) {
		const recipe = recipeOf(this)
		return build({ ...recipe, ids: [...(recipe.ids ?? []), ...ids] }) as never
	},
	where(this: object, fields) {
		const recipe = recipeOf(this)
		const tests = Object.entries(fields as Record<string, unknown>).flatMap(([field, value]) =>
			isComparison(value)
				? Object.entries(value).map(([op, operand]) => ({ [OPERATORS[op as keyof typeof OPERATORS]]: [{ var: field }, operand] }))
				: [{ "==": [{ var: field }, value] }]
		)
		return build(withPredicates(recipe, tests)) as never
	},
	wherePredicate(this: object, rule) {
		return build(withPredicates(recipeOf(this), [rule])) as never
	},
	within(this: object, window) {
		const recipe = recipeOf(this)
		const before = recipe.occurredAt ?? {}
		const from = tighter(DateTime.max, before.from, window.from)
		const to = tighter(DateTime.min, before.to, window.to)
		// No bound at all is no window: the filter stays as it was.
		if (from === undefined && to === undefined) return build(recipe) as never
		return build({
			...recipe,
			occurredAt: { ...(from === undefined ? {} : { from }), ...(to === undefined ? {} : { to }) },
		}) as never
	},
}

/** `.where`'s operators, as the JSON Logic the stores evaluate (DR-02). */
const OPERATORS = { gt: ">", gte: ">=", lt: "<", lte: "<=", ne: "!=", in: "in" } as const

/** A `.where` value that is a comparison: an object whose keys are all among the operators. */
const isComparison = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" &&
	value !== null &&
	!Array.isArray(value) &&
	Object.keys(value).length > 0 &&
	Object.keys(value).every((key) => Object.hasOwn(OPERATORS, key))

/** The recipe with `tests` added to its predicate: every one holds. */
const withPredicates = (recipe: Recipe, tests: ReadonlyArray<unknown>): Recipe => {
	const all = [...(recipe.payload === undefined ? [] : [recipe.payload]), ...tests]
	return { ...recipe, ...(all.length === 0 ? {} : { payload: all.length === 1 ? all[0] : { and: all } }) }
}

/** The bound of two that narrows more, by `pick` (`DateTime.max` for a `from`, `min` for a `to`); either may be absent. */
const tighter = (pick: typeof DateTime.max, a: DateTime.Utc | undefined, b: DateTime.Utc | undefined) =>
	a === undefined ? b : b === undefined ? a : (pick(a, b) as DateTime.Utc)

const build = (recipe: Recipe): TagFilter<AnyRegistry, string> => {
	const choices = lineageChoices(recipe)
	const leaves = recipe.tags.flatMap((t) =>
		choices.map((lineage) =>
			makeLineageEventFilter(recipe.registry, t, {
				...(recipe.payload === undefined ? {} : { payload: recipe.payload as never }),
				...(recipe.occurredAt === undefined ? {} : { occurredAt: recipe.occurredAt }),
				...(recipe.ids === undefined ? {} : { ids: recipe.ids as never }),
				lineage: lineageFor(recipe.registry, t, lineage) as never,
			})
		)
	)
	const data =
		leaves.length === 1 ? leaves[0]! : { _tag: "FilterOr", filters: leaves, eventTags: recipe.tags }
	// The narrowings live on the prototype: the filter's own fields stay its data.
	const filter = Object.assign(Object.create(narrowing) as object, data)
	recipes.set(filter, recipe)
	return filter as never
}

/**
 * One leaf per tag, all narrowed the same way (the shorthand of contract rule
 * 3): one tag gives the leaf itself, several their `or`. The tags are
 * arguments, `Filter.tag("BookLoaned", "BookReturned")`. Narrow it with
 * `.tracesTo(id, { via })`, `.tracesToAll(ids, { via })`, `.tracesToAny(ids, { via })`, `.only(id, …)`,
 * `.where({ field: value })`, `.wherePredicate(rule)` and `.within(window)`.
 *
 * @since 0.1.0
 * @public
 */
export const tag = <Reg extends AnyRegistry, const Tag extends Tags<Reg>>(
	registry: Reg,
	...tags: ReadonlyArray<Tag>
): TagFilter<Reg, Tag> => {
	// The type refuses anything but the registry's tags as arguments (no array, no options); a cast one is refused here.
	const bad = (tags as ReadonlyArray<unknown>).flatMap((t, i) =>
		typeof t === "string" && Object.hasOwn(registry.events, t)
			? []
			: [`argument ${i + 1}, ${JSON.stringify(t)}, is not a tag${typeof t === "string" ? " of the registry" : ""}`]
	)
	if (bad.length > 0)
		throw new Error(`Filter.tag: ${bad.join("; ")}; tags: ${Object.keys(registry.events)}`)
	return build({ registry, tags, lineage: [], anyOf: [] }) as never
}
