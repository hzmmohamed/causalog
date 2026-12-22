/**
 * Reducers kept warm (`docs/architecture/reducers.md` §5): from a
 * reducer fold's spec, the tables that hold its state (§5.1), the intents each
 * event writes into them (§5.2), keyed by the `groupBy` key and the parameter
 * anchors (§5.3), and how a row becomes the answer. The tables are a declared
 * projector's, run by the projector runtime (`Runtime.ts`); `reads` answers
 * `Queries.run` from them (the `WarmFolds` service) when their checkpoint is
 * exactly at the frontier asked for.
 *
 * Tables, named from the query's name and fingerprint (DR-76: a changed spec,
 * or a new revision of a tag it reads, is a new table and a replay):
 *
 * - the main table, one row per key (`p_<param>` per parameter, `gk` the
 *   `groupBy` key or `''`): per field `f<i>`, `exists`, `first`, `latest`,
 *   `min`, `max` as an ordered group (`wins`, `rank`, `reducers.md` §5.5) with
 *   the value (its encoded JSON as text), the rank (`f<i>__r`) and the witness
 *   (`f<i>__by`); `count` and `sum` as delta columns (`sum` also counts the
 *   non-integers it saw, `f<i>__x`, so the answer fails as every engine does);
 * - per `set` field `<main>__s<i>`, a row per key and value, its witness the
 *   earliest event;
 * - per excluded field (§5.4) `<main>__c<i>`, the candidates (insert-once by
 *   id, with their value and stamp), and `<main>__r<i>`, the revocations
 *   (keyed by the candidate, the earliest revoker winning), read as an
 *   anti-join and folded at read time.
 *
 * Every event that has a key inserts the main row with the same insert part
 * (the key alone), so whichever arrives first, the row is the same (§5.2).
 * Nothing is ever deleted: ordered groups take no delete.
 *
 * Not warmable (`analyse` says why; the reference and SQL engines answer): a
 * fold whose description is not a reducer spec (`list`, `reduce`, DR-76), a
 * parameter used other than as an anchor (`tracesTo(p, { via })` or
 * `.only(p)`) in every leaf of a union of leaves, a leaf anchored by
 * `anyRole` or by a path-free lineage (§5.3, open point O9), a residual
 * lineage condition with a role path, a payload predicate over a revised tag,
 * and `min`/`max` over a field whose stored form is not its value.
 *
 * Not exported by any published entry point (DR-15).
 *
 * @internal
 * @module
 */
import { Clock, DateTime, Duration, Effect, Fiber, Layer, Option, Ref, Schema as S, Semaphore } from "effect"
import * as SqlClient from "effect/sql/SqlClient"
import type * as SqlError from "effect/sql/SqlError"

import { queryFingerprint } from "../Deployment.js"
import { isIdList } from "../FilterLeaves.js"
import { filterMatcher } from "../FilterMatch.js"
import { decodePosition } from "../Position.js"
import { compareCodePoints, compareValues, reducerKit, ReducerValueNotInteger, select, tripleOf } from "../Reducer.js"
import { payloadFields, plainKind } from "../ReducerSql.js"
import { PersistedStorageError } from "../StoreErrors.js"
import { WarmFolds } from "../WarmFolds.js"
import { DdlText } from "./Ddl.js"
import * as Declaration from "./Declaration.js"
import { delta, insert, stamp, upsert } from "./Intent.js"
import * as ModelTable from "./internal/ModelTable.js"
import * as Runtime from "./Runtime.js"
import { quoteIdent } from "./SqlText.js"

import type { EventStoreReader } from "../EventStore.js"
import type { SealedEventRegistry } from "../EventRegistry.js"
import type { Sequenced } from "../StoreCapabilities.js"
import type { Fold } from "../Fold.js"
import type { FilterExpr, LineageEventFilter, LineageIds } from "../LineageEventFilter.js"
import type { Position } from "../Position.js"
import type { AnyQuery } from "../QueryRegistry.js"
import type { Exclusion, ReducerEvent, ReducerSpec } from "../Reducer.js"
import type { DeclarationItem } from "./Declaration.js"
import type { AddVector, DataIntent, Key, Values } from "./Intent.js"
import type { Context } from "effect"
import type { AnyEvent } from "./Lookup.js"
import type { HandlerSpec, RuntimeSpec } from "./Runtime.js"

// ============================================================================
// Plans
// ============================================================================

/** A reducer of the spec that is not a record: one field of the answer. */
type LeafSpec = Exclude<ReducerSpec, { readonly _tag: "All" | "GroupBy" }>

/** A leaf's selector; none for `exists` and `count`. */
const selectorOf = (s: LeafSpec): string | undefined => ("select" in s ? s.select : undefined)

/** How a selected value is stored (encoded JSON, as text), read back, and ranked. */
interface Codec {
	readonly encode: (value: unknown) => string
	readonly decode: (text: string) => unknown
	/** The rank column's type, for `min`/`max`; absent when the value has no stored order. */
	readonly rankType?: string
	readonly rank: (value: unknown) => string | number | boolean | DateTime.Utc
}

/** One field of the answer and its columns. */
export interface WarmField {
	readonly index: number
	/** `f<i>`: the column (and group) of the field in the main table. */
	readonly column: string
	readonly spec: LeafSpec
	readonly codec: Codec | undefined
	/** The `set` table, when the field is a non-excluded `set`. */
	readonly setTable?: string
	/** The candidate and revocation tables, when the field is excluded. */
	readonly excluded?: { readonly cands: string; readonly revoked: string; readonly exclusion: Exclusion }
}

/** Where a parameter's value is in an event a leaf selects: its own id, or the id at the end of a role path. */
type Anchor = { readonly _tag: "Self" } | { readonly _tag: "Path"; readonly path: string }

/** A leaf of the sources, the anchors of its parameters, and the rest of it as a matcher. */
interface AnchoredLeaf {
	readonly tag: string
	readonly anchors: Readonly<Record<string, Anchor>>
	readonly matches: (event: AnyEvent) => boolean
}

/** A query kept warm: its tables, the intents an event writes, and how rows become the answer. */
export interface WarmPlan {
	readonly query: AnyQuery
	readonly registry: SealedEventRegistry
	/** The main table. */
	readonly table: string
	/** Every table of the plan, main first. */
	readonly tables: ReadonlyArray<string>
	readonly params: ReadonlyArray<string>
	readonly fields: ReadonlyArray<WarmField>
	readonly group: Option.Option<{ readonly target: string; readonly via: Readonly<Record<string, string>> }>
	/** The tags whose events can write the tables. */
	readonly tags: ReadonlyArray<string>
	readonly items: ReadonlyArray<DeclarationItem>
	/** The shapes `ModelTable.rows` reads the tables with. */
	readonly shapes: Readonly<Record<string, ModelTable.TableShape>>
	readonly leaves: ReadonlyArray<AnchoredLeaf>
	readonly root: ReducerSpec
}

export type Analysis =
	| { readonly _tag: "Warmable"; readonly plan: WarmPlan }
	| { readonly _tag: "NotWarmable"; readonly query: string; readonly reason: string }

class NotWarmable extends Error {}

const refuse = (reason: string): never => {
	throw new NotWarmable(reason)
}

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/

/** A parameter's stand-in in probed sources: a value no event id has. */
const SENTINEL = "\u0001warm:"
const sentinelOf = (name: string) => `${SENTINEL}${name}`
const paramOfSentinel = (id: unknown): string | undefined =>
	typeof id === "string" && id.startsWith(SENTINEL) ? id.slice(SENTINEL.length) : undefined

/** A query's parameter names: the fields of its params struct. */
const paramNames = (query: AnyQuery): ReadonlyArray<string> => {
	const fields = (query.params as { readonly fields?: Readonly<Record<string, unknown>> }).fields
	return Object.keys(fields ?? {}).sort()
}

/** The codec of `selector` over events of `tag`. */
const codecOf = (registry: SealedEventRegistry, tag: string, selector: string): Codec => {
	if (selector === "id" || selector.startsWith("parents.")) {
		return { encode: (v) => JSON.stringify(v), decode: (t) => JSON.parse(t), rankType: "text", rank: (v) => v as string }
	}
	if (selector === "occurredAt") {
		return {
			encode: (v) => JSON.stringify(DateTime.formatIso(v as DateTime.Utc)),
			decode: (t) => DateTime.toUtc(DateTime.makeUnsafe(JSON.parse(t) as string)),
			rankType: "timestamp with time zone",
			rank: (v) => v as DateTime.Utc,
		}
	}
	const key = selector.slice(8)
	const field = payloadFields(registry, tag)?.[key]
	if (field === undefined) return refuse(`${tag} has no payload field ${key}`)
	const struct = S.Struct({ v: field as S.Codec<unknown, unknown> }) as unknown as S.Codec<{ readonly v: unknown }, { readonly v: unknown }>
	const encodeField = S.encodeSync(struct)
	const decodeField = S.decodeUnknownSync(struct)
	const kind = plainKind(field.ast)
	const rankType =
		kind === "string" ? "text" : kind === "number" ? "double precision" : kind === "boolean" ? "boolean" : undefined
	return {
		encode: (v) => JSON.stringify(encodeField({ v }).v),
		decode: (t) => decodeField({ v: JSON.parse(t) }).v,
		...(rankType === undefined ? {} : { rankType }),
		rank: (v) => v as string,
	}
}

/** A short, safe name from a query's name and fingerprint. */
const tableBase = (query: AnyQuery): string => {
	const slug = query.name.toLowerCase().replace(/[^a-z0-9]+/g, "_").slice(0, 20)
	const fp = queryFingerprint(query).replace(/[^A-Za-z0-9]/g, "").toLowerCase().slice(0, 12)
	return `w_${slug}_${fp}`
}

/** The leaves of the sources as anchored leaves, or why they cannot be. */
const anchorLeaves = (
	query: AnyQuery,
	registry: SealedEventRegistry,
	params: ReadonlyArray<string>
): ReadonlyArray<AnchoredLeaf> => {
	let expr: FilterExpr<SealedEventRegistry, string>
	try {
		expr = query.sources(Object.fromEntries(params.map((p) => [p, sentinelOf(p)]))) as FilterExpr<SealedEventRegistry, string>
	} catch (e) {
		return refuse(`its sources cannot be read with stand-in parameters (${String(e)})`)
	}
	const matcherOf = (leaf: LineageEventFilter<SealedEventRegistry, string>): ((event: AnyEvent) => boolean) => {
		const predicate = leaf.payloadPredicate as unknown
		if (predicate !== true && (registry.events[leaf.eventTag]?.revision ?? 0) > 0)
			refuse(`a payload predicate over ${leaf.eventTag}, whose payload was revised`)
		const definition = registry.events[leaf.eventTag]
		const schema = (definition?.currentPayload ?? definition?.payload) as S.Codec<unknown, unknown> | undefined
		const encode = predicate === true || schema === undefined ? undefined : S.encodeUnknownSync(schema)
		const match = filterMatcher(leaf as never)
		return (event) =>
			match({
				id: event.id,
				tag: event.tag,
				occurredAt: DateTime.toEpochMillis(event.occurredAt),
				payload: encode === undefined ? event.payload : encode(event.payload),
				ancestors: event.ancestors,
			})
	}
	if (params.length === 0) {
		// A residual role path would match as a superset without `backlink_paths`.
		const visit = (e: FilterExpr<SealedEventRegistry, string>): void => {
			if (e._tag !== "LineageEventFilter") return e.filters.forEach(visit)
			for (const entry of Object.values(e.lineage as Readonly<Record<string, LineageIds | undefined>>))
				if (entry !== undefined && !isIdList(entry)) refuse(`a lineage by role path or anyRole without a parameter (${e.eventTag})`)
		}
		visit(expr)
		const leaves: Array<AnchoredLeaf> = []
		const tags = new Set<string>()
		const collect = (e: FilterExpr<SealedEventRegistry, string>): void =>
			e._tag === "LineageEventFilter" ? void tags.add(e.eventTag) : e.filters.forEach(collect)
		collect(expr)
		const all = filterMatcher(expr as never)
		const encoders = new Map<string, (p: unknown) => unknown>()
		for (const tag of tags) {
			const definition = registry.events[tag]
			const schema = (definition?.currentPayload ?? definition?.payload) as S.Codec<unknown, unknown> | undefined
			if (schema !== undefined) encoders.set(tag, S.encodeUnknownSync(schema))
		}
		const hasPredicate = JSON.stringify(expr, (_, v) => (typeof v === "function" ? undefined : v)).includes('"payloadPredicate":{')
		const revised = [...tags].some((t) => (registry.events[t]?.revision ?? 0) > 0)
		if (hasPredicate && revised) refuse("a payload predicate over a revised tag")
		for (const tag of tags)
			leaves.push({
				tag,
				anchors: {},
				matches: (event) =>
					all({
						id: event.id,
						tag: event.tag,
						occurredAt: DateTime.toEpochMillis(event.occurredAt),
						payload: hasPredicate ? (encoders.get(event.tag)?.(event.payload) ?? event.payload) : event.payload,
						ancestors: event.ancestors,
					}),
			})
		return leaves
	}
	const leavesOf = (e: FilterExpr<SealedEventRegistry, string>): ReadonlyArray<LineageEventFilter<SealedEventRegistry, string>> => {
		if (e._tag === "LineageEventFilter") return [e]
		if (e._tag === "FilterAnd") return refuse("an `and` in parameterised sources")
		return e.filters.flatMap(leavesOf)
	}
	return leavesOf(expr).map((leaf) => {
		const anchors: Record<string, Anchor> = {}
		const place = (param: string, anchor: Anchor) => {
			if (anchors[param] !== undefined) refuse(`parameter ${param} anchors ${leaf.eventTag} twice`)
			anchors[param] = anchor
		}
		const lineage: Record<string, LineageIds> = {}
		for (const [tag, entry] of Object.entries(leaf.lineage as Readonly<Record<string, LineageIds | undefined>>)) {
			if (entry === undefined) continue
			const ids = isIdList(entry) ? entry : entry.ids
			const named = ids.map(paramOfSentinel)
			if (named.every((p) => p === undefined)) {
				if (!isIdList(entry)) refuse(`a lineage by role path or anyRole without a parameter (${leaf.eventTag})`)
				lineage[tag] = entry
				continue
			}
			if (ids.length !== 1) refuse(`a parameter beside other ids in ${leaf.eventTag}'s lineage`)
			if (isIdList(entry)) return refuse(`parameter ${named[0]!} anchors ${leaf.eventTag} by a path-free lineage`)
			if (!("via" in entry)) return refuse(`parameter ${named[0]!} anchors ${leaf.eventTag} by anyRole`)
			place(named[0]!, { _tag: "Path", path: entry.via })
		}
		let ids = leaf.ids
		if (ids !== undefined && ids.some((id) => paramOfSentinel(id) !== undefined)) {
			if (ids.length !== 1) refuse(`a parameter beside other ids in ${leaf.eventTag}.only(…)`)
			place(paramOfSentinel(ids[0])!, { _tag: "Self" })
			ids = undefined
		}
		const { ids: _, ...rest } = leaf
		const residual = { ...rest, lineage, ...(ids === undefined ? {} : { ids }) }
		if (JSON.stringify(residual, (_, v) => (typeof v === "function" ? undefined : v)).includes(SENTINEL))
			refuse(`a parameter used other than as an anchor in ${leaf.eventTag}`)
		for (const p of params) if (anchors[p] === undefined) refuse(`parameter ${p} does not anchor ${leaf.eventTag}`)
		return { tag: leaf.eventTag, anchors, matches: matcherOf(residual as never) }
	})
}

/** The query's warm plan, or why it has none. */
export const analyse = (query: AnyQuery): Analysis => {
	try {
		return { _tag: "Warmable", plan: plan(query) }
	} catch (e) {
		if (e instanceof NotWarmable) return { _tag: "NotWarmable", query: query.name, reason: e.message }
		throw e
	}
}

const plan = (query: AnyQuery): WarmPlan => {
	const fold = query.fold as Fold<unknown, never>
	const spec = fold.spec
	if (spec === undefined || spec._tag === "List" || tripleOf(fold) === undefined)
		return refuse("its fold is not a reducer (a list or reduce is kept for one process only, DR-76)")
	const registry = query.registry as SealedEventRegistry
	const params = paramNames(query)
	for (const p of params) if (!IDENTIFIER.test(p)) refuse(`parameter ${p} is not an identifier`)
	const base = tableBase(query)
	const inner = spec._tag === "GroupBy" ? spec.inner : spec
	const group = spec._tag === "GroupBy" ? Option.some({ target: spec.target, via: spec.via }) : Option.none()
	if (Option.isSome(group))
		for (const path of Object.values(group.value.via))
			for (const step of path.split(".")) if (!IDENTIFIER.test(step)) refuse(`groupBy path ${path}`)

	const fields: Array<WarmField> = []
	const visit = (s: ReducerSpec): void => {
		if (s._tag === "All") return Object.values(s.fields).forEach(visit)
		if (s._tag === "GroupBy") return refuse("a groupBy below the top")
		const index = fields.length
		const column = `f${index}`
		const valued = s._tag !== "Exists" && s._tag !== "Count"
		const codec = valued ? codecOf(registry, s.tag!, selectorOf(s)!) : undefined
		if ((s._tag === "Min" || s._tag === "Max") && codec?.rankType === undefined)
			refuse(`${s._tag.toLowerCase()} over ${s.select}, whose stored form is not its value`)
		const exclude = s.exclude
		if (exclude !== undefined && !IDENTIFIER.test(exclude.via)) refuse(`exclude via ${exclude.via}`)
		fields.push({
			index,
			column,
			spec: s,
			codec,
			...(s._tag === "Set" && exclude === undefined ? { setTable: `${base}__s${index}` } : {}),
			...(exclude === undefined
				? {}
				: { excluded: { cands: `${base}__c${index}`, revoked: `${base}__r${index}`, exclusion: exclude } }),
		})
	}
	visit(inner)
	const leaves = anchorLeaves(query, registry, params)

	// Declarations.
	const keyColumns = [...params.map((p) => `p_${p}`), "gk"]
	const keyDdl = keyColumns.map((c) => `${quoteIdent(c)} TEXT NOT NULL`)
	const pk = (extra: ReadonlyArray<string> = []) => `PRIMARY KEY (${[...keyColumns, ...extra].map(quoteIdent).join(", ")})`
	const mainColumns: Array<string> = []
	const lww: Array<Declaration.LwwGroup> = []
	let counts = false
	const items: Array<DeclarationItem> = []
	const shapes: Record<string, ModelTable.TableShape> = {}
	const children: Array<{ readonly name: string; readonly text: string; readonly options: Declaration.TableOptions }> = []
	const byGroup = (name: string, wins: "earliest" | "latest", rank: ReadonlyArray<string> = []): Declaration.LwwGroup => ({
		group: name === "by" ? "by" : name,
		columns: name === "by" ? ["by"] : [name, ...rank, `${name}__by`],
		...(wins === "earliest" ? { wins } : {}),
		...(rank.length > 0 ? { rank } : {}),
	})
	for (const f of fields) {
		const c = f.column
		if (f.excluded !== undefined) {
			children.push({
				name: f.excluded.cands,
				text: `CREATE TABLE ${quoteIdent(f.excluded.cands)} (${[...keyDdl, `"cand" TEXT NOT NULL`, `"v" TEXT`, `"at" TIMESTAMPTZ NOT NULL`, pk(["cand"])].join(", ")})`,
				options: {},
			})
			children.push({
				name: f.excluded.revoked,
				text: `CREATE TABLE ${quoteIdent(f.excluded.revoked)} (${[...keyDdl, `"cand" TEXT NOT NULL`, `"by" TEXT`, pk(["cand"])].join(", ")})`,
				options: { lww: [byGroup("by", "earliest")] },
			})
			continue
		}
		switch (f.spec._tag) {
			case "Exists":
				mainColumns.push(`${quoteIdent(c)} BOOLEAN NOT NULL DEFAULT false`, `${quoteIdent(`${c}__by`)} TEXT`)
				lww.push(byGroup(c, "earliest"))
				break
			case "Count":
				mainColumns.push(`${quoteIdent(c)} BIGINT NOT NULL DEFAULT 0`)
				counts = true
				break
			case "Sum":
				mainColumns.push(`${quoteIdent(c)} NUMERIC NOT NULL DEFAULT 0`, `${quoteIdent(`${c}__x`)} BIGINT NOT NULL DEFAULT 0`)
				counts = true
				break
			case "Latest":
			case "First":
				mainColumns.push(`${quoteIdent(c)} TEXT`, `${quoteIdent(`${c}__by`)} TEXT`)
				lww.push(byGroup(c, f.spec._tag === "First" ? "earliest" : "latest"))
				break
			case "Min":
			case "Max":
				mainColumns.push(`${quoteIdent(c)} TEXT`, `${quoteIdent(`${c}__r`)} ${f.codec!.rankType!.toUpperCase()}`, `${quoteIdent(`${c}__by`)} TEXT`)
				lww.push(byGroup(c, f.spec._tag === "Min" ? "earliest" : "latest", [`${c}__r`]))
				break
			case "Set":
				children.push({
					name: f.setTable!,
					text: `CREATE TABLE ${quoteIdent(f.setTable!)} (${[...keyDdl, `"v" TEXT NOT NULL`, `"by" TEXT`, pk(["v"])].join(", ")})`,
					options: { lww: [byGroup("by", "earliest")] },
				})
				break
		}
	}
	const mainOptions: Declaration.TableOptions = {
		comment: `Query ${query.name} kept warm (QL03b): one row per key.`,
		lww,
		// The contribution log makes a delta once per event and key across batches too (a redelivery).
		...(counts ? { deltas: { undo: true } } : {}),
	}
	items.push(
		Declaration.table(base, DdlText(`CREATE TABLE ${quoteIdent(base)} (${[...keyDdl, ...mainColumns, pk()].join(", ")})`), mainOptions)
	)
	for (const child of children) items.push(Declaration.table(child.name, DdlText(child.text), { comment: `Query ${query.name} kept warm (QL03b).`, ...child.options }))
	const shapeOf = (options: Declaration.TableOptions, columns: ReadonlyArray<{ readonly name: string; readonly default?: string }>): ModelTable.TableShape => {
		const groups = (options.lww ?? []).map((g) => (typeof g === "string" ? { group: g } : g))
		return {
			lww: groups.map((g) => g.group),
			stamps: Object.fromEntries(groups.map((g) => [g.group, { at: `${g.group}_at`, event: `${g.group}_event` }])),
			groupColumns: Object.fromEntries(groups.map((g) => [g.group, "columns" in g ? (g.columns ?? []) : []])),
			columns,
		}
	}
	shapes[base] = shapeOf(mainOptions, [])
	for (const child of children) shapes[child.name] = shapeOf(child.options, [])
	const tags = [
		...new Set([
			...leaves.map((l) => l.tag),
		]),
	].sort()
	return {
		query,
		registry,
		table: base,
		tables: [base, ...children.map((c) => c.name)],
		params,
		fields,
		group,
		tags,
		items,
		shapes,
		leaves,
		root: spec,
	}
}

// ============================================================================
// Intents (§5.2)
// ============================================================================

/** Reads an event by id (the runtime's batched lookup), or `undefined` when it is not stored. */
export type Fetch = (id: string) => Effect.Effect<AnyEvent | undefined, unknown>

/** The id at the end of `path` from `event`, walking `parents`; `undefined` when a step is absent. */
const along = (event: AnyEvent, path: string, fetch: Fetch): Effect.Effect<string | undefined, unknown> =>
	Effect.gen(function* () {
		const steps = path.split(".")
		let at: AnyEvent = event
		for (const [i, step] of steps.entries()) {
			const next = (at.parents as Readonly<Record<string, unknown>>)[step]
			if (typeof next !== "string") return undefined
			if (i === steps.length - 1) return next
			const parent = yield* fetch(next)
			if (parent === undefined) return undefined
			at = parent
		}
		return undefined
	})

/** The parameter values an event is selected under: one record per anchored leaf that selects it (deduped). */
const paramKeys = (plan: WarmPlan, event: AnyEvent, fetch: Fetch): Effect.Effect<ReadonlyArray<Key>, unknown> =>
	Effect.gen(function* () {
		const keys = new Map<string, Key>()
		for (const leaf of plan.leaves) {
			if (leaf.tag !== event.tag || !leaf.matches(event)) continue
			const key: Record<string, string> = {}
			let ok = true
			for (const p of plan.params) {
				const anchor = leaf.anchors[p]!
				const value = anchor._tag === "Self" ? event.id : yield* along(event, anchor.path, fetch)
				if (value === undefined) {
					ok = false
					break
				}
				key[`p_${p}`] = value
			}
			if (ok) keys.set(JSON.stringify(key), key)
		}
		return [...keys.values()]
	})

const matchesTag = (tag: string | undefined, event: AnyEvent) => tag === undefined || tag === event.tag

/** The intents `event` writes into the plan's tables (§5.2). */
export const intentsOf = (plan: WarmPlan, event: AnyEvent, fetch: Fetch): Effect.Effect<ReadonlyArray<DataIntent>, unknown> =>
	Effect.gen(function* () {
		const selected = yield* paramKeys(plan, event, fetch)
		if (selected.length === 0) return []
		// The group key: `None` for a tag with no path (a revoker, written for every group), `undefined` unresolved.
		let gk: Option.Option<string | undefined> = Option.some("")
		if (Option.isSome(plan.group)) {
			const path = plan.group.value.via[event.tag]
			gk = path === undefined ? Option.none() : Option.some(yield* along(event, path, fetch))
		}
		if (Option.isSome(gk) && gk.value === undefined) return []
		const st = stamp(event)
		const out: Array<DataIntent> = []
		for (const params of selected) {
			const keyed = Option.isSome(gk)
			const key: Key = { ...params, gk: Option.getOrElse(gk, () => "") as string }
			// Revocations: keyed by the candidate, in the revoker's group or (no path) every group.
			for (const f of plan.fields) {
				const x = f.excluded
				if (x === undefined || event.tag !== x.exclusion.revoker) continue
				const cand = (event.parents as Readonly<Record<string, unknown>>)[x.exclusion.via]
				if (typeof cand !== "string") continue
				out.push(upsert(x.revoked, { ...key, cand }, { by: event.id }, st, { group: "by", insert: {}, wins: "earliest" }))
			}
			if (!keyed) continue
			out.push(insert(plan.table, key, {}, st))
			const add: Record<string, number> = {}
			for (const f of plan.fields) {
				const s = f.spec
				if (!matchesTag(s.tag, event)) continue
				const c = f.column
				const selector = selectorOf(s)
				const value = selector === undefined ? undefined : select(event as unknown as ReducerEvent, selector)
				if (f.excluded !== undefined) {
					out.push(
						insert(f.excluded.cands, { ...key, cand: event.id }, { v: value === undefined ? null : f.codec!.encode(value), at: event.occurredAt }, st)
					)
					continue
				}
				const group = (set: Values, wins: "earliest" | "latest", rank?: ReadonlyArray<string | number | boolean | DateTime.Utc>) =>
					out.push(upsert(plan.table, key, set, st, { group: c, insert: {}, wins, ...(rank === undefined ? {} : { rank }) }))
				switch (s._tag) {
					case "Exists":
						group({ [c]: true, [`${c}__by`]: event.id }, "earliest")
						break
					case "Count":
						add[c] = (add[c] ?? 0) + 1
						break
					case "Sum":
						if (typeof value === "number") {
							add[c] = (add[c] ?? 0) + value
							add[`${c}__x`] = (add[`${c}__x`] ?? 0) + (Number.isSafeInteger(value) ? 0 : 1)
						}
						break
					case "Latest":
					case "First":
						if (value !== undefined) group({ [c]: f.codec!.encode(value), [`${c}__by`]: event.id }, s._tag === "First" ? "earliest" : "latest")
						break
					case "Min":
					case "Max":
						if (value !== undefined) {
							const rank = f.codec!.rank(value)
							group({ [c]: f.codec!.encode(value), [`${c}__r`]: rank, [`${c}__by`]: event.id }, s._tag === "Min" ? "earliest" : "latest", [rank])
						}
						break
					case "Set":
						if (value !== undefined)
							out.push(upsert(f.setTable!, { ...key, v: f.codec!.encode(value) }, { by: event.id }, st, { group: "by", insert: {}, wins: "earliest" }))
						break
				}
			}
			// One add vector per event and key (the algebra's precondition).
			if (Object.keys(add).length > 0) out.push(delta(plan.table, key, add as AddVector, event.id))
		}
		return out
	})

// ============================================================================
// Rows into answers
// ============================================================================

/** A row as read: key columns and field columns. */
export type Row = Readonly<Record<string, unknown>>

/** What the answer is read from: the main rows, and per field index its set rows or its kept candidates. */
export interface WarmRows {
	readonly main: ReadonlyArray<Row>
	readonly sets: ReadonlyMap<number, ReadonlyArray<Row>>
	/** Candidates no revocation in their group (or in every group) excludes. */
	readonly kept: ReadonlyMap<number, ReadonlyArray<Row>>
}

const text = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined)

const kit = reducerKit()

/** A reducer over one tag folding candidates at read time: the excluded field's spec without its exclusion. */
const innerTripleOf = (spec: LeafSpec) => {
	const k = kit as unknown as Record<string, (...args: ReadonlyArray<unknown>) => Fold<unknown, never>>
	const fold =
		spec._tag === "Exists"
			? k["exists"]!(spec.tag)
			: spec._tag === "Count"
				? k["count"]!(spec.tag)
				: k[spec._tag.toLowerCase()]!(spec.tag, selectorOf(spec))
	return tripleOf(fold)!
}

const timeOf = (v: unknown): DateTime.Utc =>
	DateTime.isDateTime(v) ? DateTime.toUtc(v) : DateTime.toUtc(DateTime.makeUnsafe(v as string | number | Date))

/** One field's answer for one key, from its row (and its set rows or kept candidates). */
const fieldAnswer = (f: WarmField, row: Row, rowsOf: (index: number, kind: "sets" | "kept") => ReadonlyArray<Row>): unknown => {
	const s = f.spec
	const c = f.column
	if (f.excluded !== undefined) {
		const triple = innerTripleOf(s)
		const selector = selectorOf(s)
		const events = rowsOf(f.index, "kept").map((r): ReducerEvent => {
			const raw = text(r["v"])
			const value = raw === undefined ? undefined : f.codec!.decode(raw)
			const field = selector?.startsWith("payload.") === true || selector?.startsWith("parents.") === true ? selector.slice(8) : undefined
			return {
				tag: s.tag!,
				id: r["cand"] as string,
				occurredAt: timeOf(r["at"]),
				payload: selector?.startsWith("payload.") === true ? { [field!]: value } : {},
				parents: selector?.startsWith("parents.") === true ? { [field!]: value } : {},
			}
		})
		return triple.answer(triple.addMany(triple.empty, events, {}))
	}
	switch (s._tag) {
		case "Exists":
			return row[c] === true
		case "Count":
			return Number(row[c] ?? 0)
		case "Sum": {
			if (Number(row[`${c}__x`] ?? 0) > 0) throw new ReducerValueNotInteger("(a source event)", "a non-integer")
			const n = Number(row[c] ?? 0)
			if (!Number.isSafeInteger(n)) throw new ReducerValueNotInteger("(the total)", n)
			return n
		}
		case "Latest":
		case "First":
		case "Min":
		case "Max": {
			const raw = text(row[c])
			return raw === undefined ? Option.none() : Option.some(f.codec!.decode(raw))
		}
		case "Set":
			return rowsOf(f.index, "sets")
				.map((r) => f.codec!.decode(r["v"] as string))
				.sort(compareValues)
	}
}

/** The answer of the inner spec for one key, its fields read in the order `plan` numbered them. */
const recordAnswer = (plan: WarmPlan, row: Row, rowsOf: (index: number, kind: "sets" | "kept") => ReadonlyArray<Row>): unknown => {
	let next = 0
	const build = (s: ReducerSpec): unknown => {
		if (s._tag === "All") return Object.fromEntries(Object.entries(s.fields).map(([k, f]) => [k, build(f)]))
		return fieldAnswer(plan.fields[next++]!, row, rowsOf)
	}
	return build(plan.root._tag === "GroupBy" ? plan.root.inner : plan.root)
}

/** The answer from the rows of one parameter key (`WarmRows` already filtered to it). */
export const answerFrom = (plan: WarmPlan, rows: WarmRows): unknown => {
	const of = (gk: string) => (index: number, kind: "sets" | "kept") =>
		(rows[kind].get(index) ?? []).filter((r) => r["gk"] === gk)
	if (Option.isNone(plan.group)) return recordAnswer(plan, rows.main[0] ?? {}, of(""))
	const keyed = [...rows.main].filter((r) => typeof r["gk"] === "string" && r["gk"] !== "")
	keyed.sort((a, b) => compareCodePoints(a["gk"] as string, b["gk"] as string))
	return Object.fromEntries(keyed.map((r) => [r["gk"] as string, recordAnswer(plan, r, of(r["gk"] as string))]))
}

/** The key columns `params` names. */
export const paramKey = (plan: WarmPlan, params: unknown): Readonly<Record<string, string>> => {
	const values = (params ?? {}) as Readonly<Record<string, unknown>>
	return Object.fromEntries(plan.params.map((p) => [`p_${p}`, String(values[p])]))
}

/** Rows of a `ModelTable` (the in-memory warm state) for one parameter key: the reference the stored tables equal. */
export const modelRows = (plan: WarmPlan, model: ModelTable.Model, params: unknown): WarmRows => {
	const want = paramKey(plan, params)
	const all = ModelTable.rows(model, { tables: plan.shapes })
	const tableRows = (table: string): ReadonlyArray<Row> =>
		all
			.filter((r) => r.table === table && r.lww !== null)
			.map((r) => ({
				...(Object.fromEntries(JSON.parse(r.key) as ReadonlyArray<readonly [string, unknown]>) as Row),
				...r.lww,
				...r.counters,
			}))
			.filter((r) => Object.entries(want).every(([k, v]) => r[k] === v))
	const counted = (table: string): ReadonlyArray<Row> =>
		all
			.filter((r) => r.table === table && r.lww === null && r.counters !== null)
			.map((r) => ({ ...(Object.fromEntries(JSON.parse(r.key) as ReadonlyArray<readonly [string, unknown]>) as Row), ...r.counters }))
			.filter((r) => Object.entries(want).every(([k, v]) => r[k] === v))
	const sets = new Map<number, ReadonlyArray<Row>>()
	const kept = new Map<number, ReadonlyArray<Row>>()
	for (const f of plan.fields) {
		if (f.setTable !== undefined) sets.set(f.index, tableRows(f.setTable))
		if (f.excluded !== undefined) {
			const revoked = tableRows(f.excluded.revoked)
			kept.set(
				f.index,
				tableRows(f.excluded.cands).filter(
					(c) => !revoked.some((r) => r["cand"] === c["cand"] && (r["gk"] === c["gk"] || r["gk"] === ""))
				)
			)
		}
	}
	return { main: [...tableRows(plan.table), ...counted(plan.table)], sets, kept }
}

// ============================================================================
// The projector and its reads (Postgres)
// ============================================================================

/** Handlers for every tag the plans read: each event's intents into each plan's tables. */
export const handlers = (plans: ReadonlyArray<WarmPlan>): Readonly<Record<string, HandlerSpec>> => {
	const tags = [...new Set(plans.flatMap((p) => [...p.tags, ...p.fields.flatMap((f) => (f.excluded === undefined ? [] : [f.excluded.exclusion.revoker]))]))]
	return Object.fromEntries(
		tags.map((tag) => [
			tag,
			{
				run: (event, ctx) => {
					const fetch: Fetch = (id) =>
						ctx.lookup.event(id).pipe(
							Effect.map((e): AnyEvent | undefined => e),
							Effect.catchTag("EventNotFoundError", () => Effect.succeed(undefined))
						)
					return Effect.map(
						Effect.forEach(plans, (plan) => (plan.tags.includes(event.tag) ? intentsOf(plan, event, fetch) : Effect.succeed([]))),
						(lists) => lists.flat()
					)
				},
			} satisfies HandlerSpec,
		])
	)
}

/** Options of a warm projector. */
export interface WarmOptions {
	readonly id: string
	readonly schema: string
	readonly registry: SealedEventRegistry
	readonly queries: ReadonlyArray<AnyQuery>
	readonly batchSize?: number
}

/** A warm projector: its runtime spec, the plans it keeps, and the queries it does not (with why). */
export interface WarmProjector {
	readonly spec: RuntimeSpec
	readonly plans: ReadonlyArray<WarmPlan>
	readonly notWarmable: ReadonlyArray<Extract<Analysis, { readonly _tag: "NotWarmable" }>>
}

/** The projector that keeps `queries` warm (each warmable one; the others reported). */
export const projector = (options: WarmOptions): WarmProjector => {
	const analyses = options.queries.map(analyse)
	const plans = analyses.flatMap((a) => (a._tag === "Warmable" ? [a.plan] : []))
	return {
		plans,
		notWarmable: analyses.flatMap((a) => (a._tag === "NotWarmable" ? [a] : [])),
		spec: {
			id: options.id,
			name: options.id,
			description: "Reducer folds kept warm (QL03b)",
			schema: options.schema,
			registry: options.registry,
			declaration: plans.flatMap((p) => p.items),
			handlers: handlers(plans),
			...(options.batchSize === undefined ? {} : { batchSize: options.batchSize }),
		},
	}
}

const storageError = (operation: string) => (cause: SqlError.SqlError) =>
	new PersistedStorageError({ message: `${operation}: ${cause.message}`, cause })

/** The rows of one parameter key, read from the stored tables in `schema`. */
export const storedRows = (plan: WarmPlan, schema: string, params: unknown) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient
		const want = paramKey(plan, params)
		const where = (alias: string) => Object.keys(want).map((k, i) => `${alias}.${quoteIdent(k)} = $${i + 1}`)
		const values = Object.values(want)
		const read = (table: string, alias = "t") =>
			sql.unsafe<Row>(
				`SELECT * FROM ${quoteIdent(schema)}.${quoteIdent(table)} AS ${alias}${values.length === 0 ? "" : ` WHERE ${where(alias).join(" AND ")}`}`,
				values
			).withoutTransform
		const main = yield* read(plan.table)
		const sets = new Map<number, ReadonlyArray<Row>>()
		const kept = new Map<number, ReadonlyArray<Row>>()
		for (const f of plan.fields) {
			if (f.setTable !== undefined) sets.set(f.index, yield* read(f.setTable))
			if (f.excluded !== undefined) {
				const same = [...plan.params.map((p) => `r.${quoteIdent(`p_${p}`)} = c.${quoteIdent(`p_${p}`)}`), `r."cand" = c."cand"`, `(r."gk" = c."gk" OR r."gk" = '')`]
				kept.set(
					f.index,
					yield* sql.unsafe<Row>(
						`SELECT c.* FROM ${quoteIdent(schema)}.${quoteIdent(f.excluded.cands)} AS c WHERE ${[...where("c"), `NOT EXISTS (SELECT 1 FROM ${quoteIdent(schema)}.${quoteIdent(f.excluded.revoked)} AS r WHERE ${same.join(" AND ")})`].join(" AND ")}`,
						values
					).withoutTransform
				)
			}
		}
		return { main, sets, kept } satisfies WarmRows
	})

/**
 * The projector's checkpoint (the last sequence its tables include), if it has one: none before its first setup has
 * made the checkpoints table (a `warmOnActivity` projector its first read started).
 */
const checkpointOf = (schema: string, projectorId: string) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		Effect.flatMap(
			sql.unsafe<{ readonly present: boolean }>(`SELECT to_regclass($1) IS NOT NULL AS present`, [
				`${quoteIdent(schema)}.projection_checkpoints`,
			]).withoutTransform,
			([table]) =>
				table?.present !== true
					? Effect.succeed([])
					: sql.unsafe<{ readonly n: string | number }>(
							`SELECT last_sequence_number AS n FROM ${quoteIdent(schema)}.projection_checkpoints WHERE projection_id = $1`,
							[projectorId]
						).withoutTransform
		)
	).pipe(Effect.map((rows) => (rows[0] === undefined ? Option.none() : Option.some(Number(rows[0].n)))))

/**
 * `WarmFolds` over a warm projector's stored tables: a query it keeps is
 * answered from its rows when the projector's checkpoint is exactly the
 * frontier's sequence, read before and after the rows (a batch committed in
 * between: `None`, and the next engine answers).
 */
export const reads = (warm: WarmProjector): Layer.Layer<WarmFolds, never, SqlClient.SqlClient> =>
	Layer.effect(
		WarmFolds,
		Effect.map(SqlClient.SqlClient, (sql) => ({ read: readerOf(warm, sql) }))
	)

/** `WarmFolds.read` over one warm projector's stored tables (see {@link reads}). */
const readerOf = (warm: WarmProjector, sql: SqlClient.SqlClient): WarmFolds["Service"]["read"] => {
	const byQuery = new Map(warm.plans.map((p) => [p.query.name, p]))
	const schema = warm.spec.schema
	return (query, params, frontier) => {
		const plan = byQuery.get(query.name)
		const seq = Option.map(decodePosition(frontier), (p) => p.seq)
		if (plan === undefined || plan.query !== query || Option.isNone(seq)) return Effect.succeed(Option.none())
		return Effect.gen(function* () {
			const before = yield* checkpointOf(schema, warm.spec.id)
			if (!Option.contains(before, seq.value)) return Option.none()
			const rows = yield* storedRows(plan, schema, params)
			const after = yield* checkpointOf(schema, warm.spec.id)
			if (!Option.contains(after, seq.value)) return Option.none()
			return Option.some(answerFrom(plan, rows))
		}).pipe(Effect.mapError(storageError("WarmFolds.read")), Effect.provideService(SqlClient.SqlClient, sql))
	}
}

// ============================================================================
// Policies (Q07): the warm projectors a model's policies ask for
// ============================================================================

/** Options of {@link keep}. */
export interface KeepOptions {
	/** The schema the warm tables and their checkpoints live in. */
	readonly schema: string
	readonly registry: SealedEventRegistry
	/** The model's queries; those with `alwaysWarm` or `warmOnActivity` are kept warm, the others are not read here. */
	readonly queries: ReadonlyArray<AnyQuery>
	readonly batchSize?: number
}

/** The services a warm projector runs with. */
type RunsWith = SqlClient.SqlClient | EventStoreReader | Sequenced

/**
 * How often an idle warm projector advances to the head. A warm table answers only when it is exactly at the
 * frontier asked for, so an append its queries do not read leaves it behind until the next tick: shorter than
 * the runtime's default second.
 */
const WARM_IDLE_TICK = "250 millis"

/** The projector id of the `alwaysWarm` queries, and of one `warmOnActivity` query. */
const ALWAYS_ID = "causalog_warm"
const activityId = (query: AnyQuery) => `causalog_warm_activity_${query.name}`

/**
 * Runs `warm` under the projector runtime's long-running runner (its lease,
 * its subscription, the idle advance to the head) until interrupted. A
 * failure is logged and ends it: the warm table then falls behind, and the
 * other engines answer.
 */
const running = (warm: WarmProjector, services: Context.Context<RunsWith>): Effect.Effect<void> =>
	Runtime.make({ ...warm.spec, idleTick: WARM_IDLE_TICK }).run.pipe(
		Effect.provide(services),
		Effect.catchCause((cause) => Effect.logError(`Materialize: the warm projector ${warm.spec.id} stopped`, cause))
	)

/**
 * `WarmFolds` for a model's materialisation policies (`Materialize.layer`,
 * Q07-3): one warm projector for the `alwaysWarm` queries, run for as long
 * as the layer's scope; one per `warmOnActivity` query, started by the
 * query's first read and stopped once `idle` passes with no read (Q07-4).
 * A read never waits for a projector: until its table is exactly at the
 * frontier it answers `None`, and `Queries.run`'s other engines answer. A
 * query whose fold is not a reducer is not warmable and is never read here.
 */
export const keep = (options: KeepOptions): Layer.Layer<WarmFolds, never, RunsWith> =>
	Layer.effect(
		WarmFolds,
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient
			const services = yield* Effect.context<RunsWith>()
			const scope = yield* Effect.scope
			const make = (id: string, queries: ReadonlyArray<AnyQuery>) =>
				projector({
					id,
					schema: options.schema,
					registry: options.registry,
					queries,
					...(options.batchSize === undefined ? {} : { batchSize: options.batchSize }),
				})
			/** Per kept query: the read of its projector, after `touch` (a read's activity). */
			const kept = new Map<string, { readonly read: WarmFolds["Service"]["read"]; readonly touch: Effect.Effect<void> }>()

			const always = make(
				ALWAYS_ID,
				options.queries.filter((q) => q.materialize?._tag === "AlwaysWarm")
			)
			if (always.plans.length > 0) {
				yield* Effect.forkIn(running(always, services), scope)
				const read = readerOf(always, sql)
				for (const plan of always.plans) kept.set(plan.query.name, { read, touch: Effect.void })
			}

			for (const query of options.queries) {
				const policy = query.materialize
				if (policy?._tag !== "WarmOnActivity") continue
				const warm = make(activityId(query), [query])
				if (warm.plans.length === 0) continue
				const idle = Duration.toMillis(policy.idle)
				const lastRead = yield* Ref.make(0)
				const current = yield* Ref.make(Option.none<Fiber.Fiber<void>>())
				const lock = yield* Semaphore.make(1)
				// Ends once `idle` has passed since the last read.
				const idleWatch: Effect.Effect<void> = Effect.gen(function* () {
					const now = yield* Clock.currentTimeMillis
					const left = idle - (now - (yield* Ref.get(lastRead)))
					if (left <= 0) return
					yield* Effect.sleep(Duration.millis(left))
					return yield* idleWatch
				})
				const start = lock.withPermits(1)(
					Effect.gen(function* () {
						if (Option.isSome(yield* Ref.get(current))) return
						const fiber = yield* Effect.forkIn(
							Effect.raceFirst(running(warm, services), idleWatch).pipe(
								Effect.ensuring(lock.withPermits(1)(Ref.set(current, Option.none())))
							),
							scope
						)
						yield* Ref.set(current, Option.some(fiber))
					})
				)
				const touch = Effect.andThen(
					Effect.flatMap(Clock.currentTimeMillis, (now) => Ref.set(lastRead, now)),
					start
				)
				kept.set(query.name, { read: readerOf(warm, sql), touch })
			}

			return {
				read: (query: AnyQuery, params: unknown, frontier: Position) => {
					const entry = kept.get(query.name)
					return entry === undefined ? Effect.succeed(Option.none()) : Effect.andThen(entry.touch, entry.read(query, params, frontier))
				},
			}
		})
	)
