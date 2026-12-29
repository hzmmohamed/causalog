/**
 * A query printed as Cypher/GQL text (`docs/architecture/reducers.md` §7): its sources as a `MATCH`
 * pattern, its fold as the `RETURN`. Pure, and for reading only: what an MCP client or an OpenAPI reader
 * is shown beside the query's description. Nothing parses it back yet.
 *
 * The event DAG reads as a property graph (`query-language.md` §3.7): nodes are events labelled by tag,
 * properties are payload fields, edges are backlinks labelled by role key and pointing to the ancestor.
 *
 *     MATCH (e:PackageScanned)-[:assignment]->(:PackageAssigned)-[:package]->(:PackageRegistered {id: $pkg})
 *     RETURN e ORDER BY e.occurredAt, e.id   // list: each e mapped in TypeScript
 *
 * Sources are a function of the parameters, so they are printed by applying that function to stand-in
 * parameters, each of which prints as `$name` (the stand-in input of DR-69). A source that computes with a
 * parameter's value, instead of passing it into the filter, cannot be printed that way; the printout then
 * says so in a comment rather than failing.
 */
import { DateTime } from "effect"

import { backlinkTargets } from "./EventRegistry.js"
import { isIdList } from "./FilterLeaves.js"

import type { AnyRegistry } from "./EventRegistry.js"
import type { Fold } from "./Fold.js"
import type { FoldSpec, ReducerSpec } from "./Reducer.js"
import type { FilterExpr, LineageEventFilter, LineageIds } from "./LineageEventFilter.js"

/** What `describe` reads of a query: structural, so any query of any registry is accepted. */
export interface Describable {
	readonly name: string
	readonly registry: AnyRegistry
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the parameters' type varies per query
	readonly sources: (params: any) => FilterExpr<AnyRegistry, string>
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the event type varies per query
	readonly fold: Fold<unknown, any>
}

// ============================================================================
// Stand-in parameters
// ============================================================================

/** A stand-in parameter is this prefix and the parameter's name: a string, so it passes where an id does. */
const STAND_IN = "\u0000$param:"

const standIns = (): Record<string, string> =>
	new Proxy({} as Record<string, string>, {
		get: (_, key) => (typeof key === "string" ? `${STAND_IN}${key}` : undefined),
	})

const standInName = (value: unknown): string | undefined =>
	typeof value === "string" && value.startsWith(STAND_IN) ? value.slice(STAND_IN.length) : undefined

// ============================================================================
// Names and values
// ============================================================================

/**
 * Cypher's reserved words (openCypher, Neo4j 5): a parameter or property named by one is quoted with
 * backticks. Labels and relationship types are not, as Cypher accepts a keyword after the colon.
 */
const KEYWORDS: ReadonlySet<string> = new Set([
	"all", "and", "as", "asc", "ascending", "by", "call", "case", "contains", "create", "delete", "desc",
	"descending", "detach", "distinct", "do", "drop", "else", "end", "ends", "exists", "false", "for", "in",
	"is", "limit", "mandatory", "match", "merge", "not", "null", "of", "on", "optional", "or", "order",
	"remove", "return", "scalar", "set", "skip", "starts", "then", "true", "union", "unique", "unwind",
	"when", "where", "with", "xor", "yield", "constraint", "index", "node", "relationship",
])

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/

/** A parameter, property or variable name, quoted when it is a keyword or not an identifier. */
const name = (raw: string): string =>
	IDENTIFIER.test(raw) && !KEYWORDS.has(raw.toLowerCase()) ? raw : `\`${raw.replaceAll("`", "``")}\``

const parameter = (raw: string): string => `$${name(raw)}`

/** A literal (or a stand-in parameter) as a Cypher expression. */
const value = (v: unknown): string => {
	const param = standInName(v)
	if (param !== undefined) return parameter(param)
	if (v === null || v === undefined) return "null"
	if (typeof v === "string") return `'${v.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`
	if (typeof v === "number" || typeof v === "boolean") return String(v)
	if (Array.isArray(v)) return `[${v.map(value).join(", ")}]`
	if (DateTime.isDateTime(v)) return `datetime('${DateTime.formatIso(DateTime.toUtc(v))}')`
	return `'${JSON.stringify(v)}'`
}

/** A property map, `{id: $pkg, reason: 'LATE'}`, or nothing when empty. */
const properties = (props: ReadonlyArray<readonly [string, string]>): string =>
	props.length === 0 ? "" : ` {${props.map(([k, v]) => `${name(k)}: ${v}`).join(", ")}}`

// ============================================================================
// Payload predicates (JSON Logic) as WHERE
// ============================================================================

const BINARY: Readonly<Record<string, string>> = {
	"==": "=",
	"===": "=",
	"!=": "<>",
	"!==": "<>",
	">": ">",
	">=": ">=",
	"<": "<",
	"<=": "<=",
	in: "IN",
}

const isOperation = (rule: unknown): boolean =>
	typeof rule === "object" && rule !== null && !Array.isArray(rule) && !("var" in rule)

const isVar = (rule: unknown): rule is { readonly var: string } =>
	typeof rule === "object" && rule !== null && !Array.isArray(rule) && "var" in rule

const fieldOf = (path: string): string => `e.${path.split(".").map(name).join(".")}`

/** A JSON Logic rule over the payload as a Cypher expression over `e`'s properties. */
const predicate = (rule: unknown, nested = false): string => {
	if (typeof rule !== "object" || rule === null || Array.isArray(rule)) return value(rule)
	if (isVar(rule)) return fieldOf(rule.var)
	const [op, rawArgs] = Object.entries(rule)[0] ?? ["", []]
	const args: ReadonlyArray<unknown> = Array.isArray(rawArgs) ? rawArgs : [rawArgs]
	const wrap = (text: string) => (nested ? `(${text})` : text)
	if (op === "and" || op === "or")
		return wrap(args.map((a) => predicate(a, true)).join(op === "and" ? " AND " : " OR "))
	if (op === "!") return isOperation(args[0]) ? `NOT (${predicate(args[0])})` : `NOT ${predicate(args[0])}`
	const binary = BINARY[op]
	if (binary !== undefined) return `${predicate(args[0], true)} ${binary} ${predicate(args[1], true)}`
	return `${op}(${args.map((a) => predicate(a)).join(", ")})`
}

/**
 * A predicate split into what reads as the node's property map (`.where({ f: v })`: equalities of a
 * top-level field to a value) and the rest, which goes to `WHERE`.
 */
const splitPredicate = (
	rule: unknown
): { readonly props: ReadonlyArray<readonly [string, string]>; readonly rest: ReadonlyArray<unknown> } => {
	if (rule === true || rule === undefined) return { props: [], rest: [] }
	const parts: ReadonlyArray<unknown> =
		typeof rule === "object" && rule !== null && "and" in rule && Array.isArray(rule.and) ? rule.and : [rule]
	const props: Array<readonly [string, string]> = []
	const rest: Array<unknown> = []
	for (const part of parts) {
		const eq = typeof part === "object" && part !== null && "==" in part ? part["=="] : undefined
		if (
			Array.isArray(eq) &&
			isVar(eq[0]) &&
			!eq[0].var.includes(".") &&
			(typeof eq[1] !== "object" || eq[1] === null)
		)
			props.push([eq[0].var, value(eq[1])])
		else rest.push(part)
	}
	return { props, rest }
}

// ============================================================================
// Sources as MATCH
// ============================================================================

type Leaf = LineageEventFilter<AnyRegistry, string>

/**
 * The expression as a union of conjunctions: each conjunction is the leaves an event must all match, of
 * one tag (`Filter.and` of leaves of different tags selects nothing, and is dropped).
 */
const conjunctions = (expr: FilterExpr<AnyRegistry, string>): ReadonlyArray<ReadonlyArray<Leaf>> => {
	switch (expr._tag) {
		case "LineageEventFilter":
			return [[expr as Leaf]]
		case "FilterOr":
			return expr.filters.flatMap(conjunctions)
		case "FilterAnd":
			return expr.filters
				.map(conjunctions)
				.reduce<ReadonlyArray<ReadonlyArray<Leaf>>>(
					(acc, parts) =>
						acc.flatMap((left) =>
							parts.flatMap((right) =>
								left.length === 0 || left[0]!.eventTag === right[0]!.eventTag ? [[...left, ...right]] : []
							)
						),
					[[]]
				)
	}
}

/** The labels of the nodes a role path passes through, hop by hop (`A|B` across a union backlink). */
const hopLabels = (registry: AnyRegistry, tag: string, via: ReadonlyArray<string>): ReadonlyArray<string> => {
	const labels: Array<string> = []
	let current: ReadonlyArray<string> = [tag]
	for (const key of via) {
		current = [...new Set(current.flatMap((t) => backlinkTargets(registry.events?.[t]?.backlinks[key])))]
		labels.push(current.join("|"))
	}
	return labels
}

/** One lineage leg: the edges from `e` to an anchor, without the leading `(e…)`. */
const leg = (registry: AnyRegistry, tag: string, target: string, entry: LineageIds, id: string): string => {
	const anchor = (label: string) => `(:${label}${properties([["id", value(id)]])})`
	if (isIdList(entry)) {
		// A plain id list: the one path the registry has from the tag to the target, if it has one.
		const path = onlyPath(registry, tag, target)
		return path === undefined ? `-[*]->${anchor(target)}` : viaLeg(registry, tag, path, anchor)
	}
	return "via" in entry ? viaLeg(registry, tag, entry.via.split("."), anchor) : `-[*]->${anchor(target)}`
}

const viaLeg = (
	registry: AnyRegistry,
	tag: string,
	via: ReadonlyArray<string>,
	anchor: (label: string) => string
): string => {
	const labels = hopLabels(registry, tag, via)
	return via
		.map((key, i) => `-[:${key}]->${i === via.length - 1 ? anchor(labels[i]!) : `(:${labels[i]})`}`)
		.join("")
}

/** The single backlink path from `tag` to `target`, if there is exactly one. */
const onlyPath = (registry: AnyRegistry, tag: string, target: string): ReadonlyArray<string> | undefined => {
	const found: Array<ReadonlyArray<string>> = []
	const walk = (current: string, path: ReadonlyArray<string>, seen: ReadonlySet<string>): void => {
		for (const [key, definition] of Object.entries(registry.events?.[current]?.backlinks ?? {}))
			for (const next of backlinkTargets(definition)) {
				if (found.length > 1) return
				if (seen.has(next)) continue
				if (next === target) found.push([...path, key])
				else walk(next, [...path, key], new Set([...seen, next]))
			}
	}
	walk(tag, [], new Set([tag]))
	return found.length === 1 ? found[0] : undefined
}

/** One conjunction (leaves of one tag) as `MATCH <pattern> [WHERE <conditions>]`. */
const matchClause = (registry: AnyRegistry, leaves: ReadonlyArray<Leaf>, extra: ReadonlyArray<string> = []): string => {
	const tag = leaves[0]!.eventTag
	const props: Array<readonly [string, string]> = []
	const where: Array<string> = []
	const legs: Array<string> = []
	for (const leaf of leaves) {
		if (leaf.ids !== undefined) {
			if (leaf.ids.length === 1) props.unshift(["id", value(leaf.ids[0])])
			else where.push(`e.id IN ${value(leaf.ids)}`)
		}
		const split = splitPredicate(leaf.payloadPredicate)
		props.push(...split.props)
		where.push(...split.rest.map((rule) => predicate(rule, split.rest.length > 1)))
		if (leaf.occurredAt?.from !== undefined) where.push(`e.occurredAt >= ${value(leaf.occurredAt.from)}`)
		if (leaf.occurredAt?.to !== undefined) where.push(`e.occurredAt < ${value(leaf.occurredAt.to)}`)
		// A union-ended path names its ancestor under every member: one leg per (path, id).
		const seen = new Set<string>()
		for (const [target, entry] of Object.entries(leaf.lineage as Record<string, LineageIds | undefined>)) {
			if (entry === undefined) continue
			const ids = isIdList(entry) ? entry : entry.ids
			const key = isIdList(entry) ? target : "via" in entry ? `via:${entry.via}` : `any:${target}`
			for (const id of ids) {
				if (seen.has(`${key}:${id}`)) continue
				seen.add(`${key}:${id}`)
				legs.push(leg(registry, tag, target, entry, id))
			}
		}
	}
	const node = `(e:${tag}${properties(props)})`
	legs.push(...extra)
	const pattern = legs.length === 0 ? node : [`${node}${legs[0]}`, ...legs.slice(1).map((l) => `(e)${l}`)].join(", ")
	return `MATCH ${pattern}${where.length === 0 ? "" : ` WHERE ${where.join(" AND ")}`}`
}

/**
 * The sources as a `MATCH`, or a `CALL { … UNION … }` of them binding `e`, with `legs` (extra edges from `e`
 * that the fold reads: a `backlinks` selector's node, a `groupBy` key) in the `MATCH` when there is one, or as
 * `OPTIONAL MATCH` lines after the `CALL`.
 */
const sourcesClause = (
	registry: AnyRegistry,
	expr: FilterExpr<AnyRegistry, string>,
	legs: ReadonlyArray<string> = []
): string => {
	const parts = conjunctions(expr)
	if (parts.length === 0) return "MATCH (e) WHERE false   // the sources select no event"
	if (parts.length === 1) return matchClause(registry, parts[0]!, legs)
	const union = parts.map((leaves, i) => `  ${i === 0 ? "" : "UNION "}${matchClause(registry, leaves)} RETURN e`)
	return ["CALL {", ...union, "}", ...legs.map((l) => `OPTIONAL MATCH (e)${l}`)].join("\n")
}

/** The one tag the sources select, when they are a single `MATCH`. */
const singleTag = (expr: FilterExpr<AnyRegistry, string>): string | undefined => {
	const parts = conjunctions(expr)
	return parts.length === 1 ? parts[0]![0]!.eventTag : undefined
}

// ============================================================================
// The fold as RETURN
// ============================================================================

const ORDER = "e.occurredAt, e.id"

/** What printing a reducer needs: the registry, and the one tag of a single `MATCH` (no `CASE` for it). */
interface ReturnContext {
	readonly registry: AnyRegistry
	readonly single: string | undefined
}

/** A selector as a Cypher expression over `e` (a `backlinks` key reads the node its leg binds). */
const selected = (selector: string): string => {
	if (selector === "id") return "e.id"
	if (selector === "occurredAt") return "e.occurredAt"
	if (selector.startsWith("payload.")) return `e.${name(selector.slice(8))}`
	return `${name(selector.slice(10))}.id`
}

const AGGREGATE: Readonly<Record<string, string>> = {
	Sum: "sum",
	Min: "min",
	Max: "max",
	Latest: "latest",
	First: "first",
	Set: "collect(DISTINCT",
}

/** One reducer (not `all`, not `groupBy`) as an aggregate over `e`. */
const aggregate = (spec: ReducerSpec, ctx: ReturnContext): string => {
	if (spec._tag === "All" || spec._tag === "GroupBy") throw new TypeError("Pattern: a record or group is not one aggregate")
	const tag = spec.tag
	const value = "select" in spec ? selected(spec.select) : "e"
	const exclusion =
		spec.exclude === undefined ? "" : ` AND NOT EXISTS { (:${spec.exclude.revoker})-[:${spec.exclude.via}]->(e) }`
	const operand =
		tag === undefined || (tag === ctx.single && exclusion === "")
			? value
			: `CASE WHEN e:${tag}${exclusion} THEN ${value} END`
	switch (spec._tag) {
		case "Exists":
			return `count(${operand}) > 0`
		case "Count":
			return `count(${operand})`
		case "Set":
			return `collect(DISTINCT ${operand})`
		default:
			return `${AGGREGATE[spec._tag]}(${operand})`
	}
}

/** A reducer as `RETURN` items: an aggregate, or `all`'s fields aliased. */
const items = (spec: ReducerSpec, ctx: ReturnContext, alias?: string): ReadonlyArray<string> =>
	spec._tag === "All"
		? Object.entries(spec.fields).flatMap(([k, field]) => items(field, ctx, k))
		: [alias === undefined ? aggregate(spec, ctx) : `${aggregate(spec, ctx)} AS ${name(alias)}`]

/** The backlink keys a spec selects, in order of first use. */
const parentKeys = (spec: FoldSpec): ReadonlyArray<string> => {
	const keys: Array<string> = []
	const walk = (s: FoldSpec): void => {
		switch (s._tag) {
			case "All":
				Object.values(s.fields).forEach(walk)
				return
			case "GroupBy":
				walk(s.inner)
				return
			case "List":
				for (const selector of Object.values(s.fields)) if (selector.startsWith("backlinks.")) keys.push(selector.slice(10))
				return
			default:
				if ("select" in s && s.select.startsWith("backlinks.")) keys.push(s.select.slice(10))
		}
	}
	walk(spec)
	return [...new Set(keys)]
}

/** Whether a spec uses `latest` or `first`, which Cypher lacks: the printout then defines them. */
const usesLatestOrFirst = (spec: FoldSpec): boolean =>
	spec._tag === "All"
		? Object.values(spec.fields).some(usesLatestOrFirst)
		: spec._tag === "GroupBy"
			? usesLatestOrFirst(spec.inner)
			: spec._tag === "Latest" || spec._tag === "First"

const LEGEND = "// latest(x), first(x): x of the row with the greatest, least (e.occurredAt, e.id)"

/** A role path from `tag` as a leg ending at `(<variable>:<target>)`. */
const keyLeg = (registry: AnyRegistry, tag: string, path: string, variable: string, target: string): string => {
	const via = path.split(".")
	const labels = hopLabels(registry, tag, via)
	return via.map((key, i) => `-[:${key}]->${i === via.length - 1 ? `(${variable}:${target})` : `(:${labels[i]})`}`).join("")
}

/** The query as Cypher/GQL text, its sources applied to stand-ins. */
const printed = (query: Describable, sources: FilterExpr<AnyRegistry, string>): string => {
	const fold = query.fold
	const spec = fold.spec
	if (spec === undefined) return `${sourcesClause(query.registry, sources)}\n${returnClause(fold)}`
	const ctx: ReturnContext = { registry: query.registry, single: singleTag(sources) }
	const legs = parentKeys(spec).map((key) => `-[:${key}]->(${name(key)})`)
	const lines: Array<string> = []
	const legend = usesLatestOrFirst(spec) ? [LEGEND] : []
	if (spec._tag === "List") {
		lines.push(sourcesClause(query.registry, sources, legs))
		const fields = Object.entries(spec.fields).map(([k, selector]) => `${selected(selector)} AS ${name(k)}`)
		lines.push(`RETURN ${fields.join(", ")} ORDER BY ${ORDER}`)
		return lines.join("\n")
	}
	if (spec._tag !== "GroupBy") {
		lines.push(sourcesClause(query.registry, sources, legs))
		const returned = items(spec, ctx)
		lines.push(`RETURN ${returned.join(", ")}`, ...legend)
		return lines.join("\n")
	}
	const group = spec
	const paths = Object.entries(group.via)
	const target = group.target
	if (paths.length === 1 && ctx.single !== undefined) {
		const [tag, path] = paths[0]!
		lines.push(sourcesClause(query.registry, sources, [...legs, keyLeg(query.registry, tag, path, "k", target)]))
	} else {
		lines.push(sourcesClause(query.registry, sources, legs))
		paths.forEach(([tag, path], i) => lines.push(`OPTIONAL MATCH (e:${tag})${keyLeg(query.registry, tag, path, `k${i + 1}`, target)}`))
		const carried = ["e", ...parentKeys(group).map(name)]
		const key = paths.length === 1 ? "k1" : `coalesce(${paths.map((_, i) => `k${i + 1}`).join(", ")})`
		lines.push(`WITH ${carried.join(", ")}, ${key} AS k WHERE k IS NOT NULL`)
	}
	const inner = group.inner._tag === "All" ? items(group.inner, ctx) : items(group.inner, ctx, "value")
	lines.push(`RETURN k.id AS key, ${inner.join(", ")}`, ...legend)
	return lines.join("\n")
}

/**
 * The fold's `RETURN`. One case per fold kind: the reducers (`reducers.md` §7.1, `agg(CASE WHEN
 * e:T THEN x END)` per reducer, `RETURN r₁ AS a, …` for `all`, the key leg for `groupBy`) add their cases
 * here, from the fold's spec.
 */
const returnClause = (fold: Fold<unknown, unknown>): string => {
	switch (fold.kind) {
		case "exists":
			return "RETURN count(e) > 0"
		case "count":
			return "RETURN count(e)"
		case "list":
			return `RETURN e ORDER BY ${ORDER}   // list: each e mapped in TypeScript`
		case "reduce":
			return `WITH e ORDER BY ${ORDER} RETURN reduce(s = init, x IN collect(e) | step(s, x))   // reduce: opaque`
		case "reducer":
			throw new TypeError("Pattern: a reducer prints from its spec")
	}
}

/**
 * The query as Cypher/GQL text (`reducers.md` §7): its sources as a pattern, parameters as `$name`, its
 * fold as the `RETURN`. Sources that cannot be applied to stand-in parameters print as a comment.
 *
 * **Example** (A query as a graph pattern)
 *
 * ```ts
 * import { describeQuery } from "causalog/store"
 * import { LoansOfMember } from "./library.js"
 *
 * export const text = describeQuery(LoansOfMember)
 * // MATCH (e:BookLoaned)-[:member]->(:MemberRegistered {id: $member}), then the list fold's RETURN
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const describe = (query: Describable): string => {
	let sources: FilterExpr<AnyRegistry, string>
	try {
		sources = query.sources(standIns())
	} catch {
		return `// ${query.name}: its sources compute with a parameter's value, so they print only for given parameters`
	}
	return printed(query, sources)
}
