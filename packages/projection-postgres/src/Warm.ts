
import { Clock, Context, DateTime, Deferred, Duration, Effect, Fiber, Layer, Option, Ref, Schedule, Schema as S, Semaphore, SubscriptionRef } from "effect"
import type { Scope } from "effect"
import * as SqlClient from "effect/sql/SqlClient"
import * as SqlError from "effect/sql/SqlError"
import * as Declaration from "./Declaration.js"
import type { DeclarationItem } from "./Declaration.js"
import type { AnyEvent } from "./Lookup.js"
import { LeaseSession, makeSession } from "./Lease.js"
import * as QueryFreshness from "./QueryFreshness.js"
import * as Runtime from "./Runtime.js"
import type { BuiltRuntimeProjector, HandlerSpec, RuntimeSpec } from "./Runtime.js"
import type { CatchUpUnit } from "./CatchUp.js"
import { TABLE as UNDECODABLE_TABLE } from "./Undecodable.js"
import type { FilterExpr, LineageEventFilter, Position } from "causalog/store"
import type { Registry } from "causalog"
import type { Fold, ReadFailure, StorageFailure } from "causalog"
import type { QueryRegistry } from "causalog/store"
import { EventStoreReader, Sequenced } from "causalog/store"
import type { Model } from "causalog"
import { Ddl, Freshness, Intent, ModelTable } from "@causalog/projection"
import { Deployment, Materialize, Reducers } from "causalog"
import { SqlText } from "@causalog/projection/internal"
import { WarmFolds, compareCodePoints, isStorageFailure, compareValues, decodePosition, isIdList, payloadFields, plainKind, reducerKit, select, tripleOf, type ReducerEvent } from "causalog/internal"
import { filterMatcher, storageFailureOf, type LineageIds } from "causalog/store/authoring"

// ============================================================================
// Plans
// ============================================================================

/** A reducer of the spec that is not a record: one field of the answer. */
type LeafSpec = Exclude<Reducers.Spec, { readonly _tag: "All" | "GroupBy" }>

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
	readonly excluded?: { readonly cands: string; readonly revoked: string; readonly exclusion: Reducers.Exclusion }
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
	readonly query: QueryRegistry.AnyQuery
	readonly registry: Registry.Any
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
	readonly root: Reducers.Spec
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
const paramNames = (query: QueryRegistry.AnyQuery): ReadonlyArray<string> => {
	const fields = (query.params as { readonly fields?: Readonly<Record<string, unknown>> }).fields
	return Object.keys(fields ?? {}).sort()
}

/** The codec of `selector` over events of `tag`. */
const codecOf = (registry: Registry.Any, tag: string, selector: string): Codec => {
	if (selector === "id" || selector.startsWith("backlinks.")) {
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
const tableBase = (query: QueryRegistry.AnyQuery): string => {
	const slug = query.name.toLowerCase().replace(/[^a-z0-9]+/g, "_").slice(0, 20)
	const fp = Deployment.queryFingerprint(query).replace(/[^A-Za-z0-9]/g, "").toLowerCase().slice(0, 12)
	return `w_${slug}_${fp}`
}

/** The leaves of the sources as anchored leaves, or why they cannot be. */
const anchorLeaves = (
	query: QueryRegistry.AnyQuery,
	registry: Registry.Any,
	params: ReadonlyArray<string>
): ReadonlyArray<AnchoredLeaf> => {
	let expr: FilterExpr<Registry.Any, string>
	try {
		expr = query.sources(Object.fromEntries(params.map((p) => [p, sentinelOf(p)]))) as FilterExpr<Registry.Any, string>
	} catch (e) {
		return refuse(`its sources cannot be read with stand-in parameters (${String(e)})`)
	}
	const matcherOf = (leaf: LineageEventFilter<Registry.Any, string>): ((event: AnyEvent) => boolean) => {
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
		const visit = (e: FilterExpr<Registry.Any, string>): void => {
			if (e._tag !== "LineageEventFilter") return e.filters.forEach(visit)
			for (const entry of Object.values(e.lineage as Readonly<Record<string, LineageIds | undefined>>))
				if (entry !== undefined && !isIdList(entry)) refuse(`a lineage by role path or anyRole without a parameter (${e.eventTag})`)
		}
		visit(expr)
		const leaves: Array<AnchoredLeaf> = []
		const tags = new Set<string>()
		const collect = (e: FilterExpr<Registry.Any, string>): void =>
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
	const leavesOf = (e: FilterExpr<Registry.Any, string>): ReadonlyArray<LineageEventFilter<Registry.Any, string>> => {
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
export const analyse = (query: QueryRegistry.AnyQuery): Analysis => {
	try {
		return { _tag: "Warmable", plan: plan(query) }
	} catch (e) {
		if (e instanceof NotWarmable) return { _tag: "NotWarmable", query: query.name, reason: e.message }
		throw e
	}
}

const plan = (query: QueryRegistry.AnyQuery): WarmPlan => {
	const fold = query.fold as Fold<unknown, never>
	const spec = fold.spec
	if (spec === undefined || spec._tag === "List" || tripleOf(fold) === undefined)
		return refuse("its fold is not a reducer (a list or reduce is kept for one process only, DR-76)")
	const registry = query.registry as Registry.Any
	const params = paramNames(query)
	for (const p of params) if (!IDENTIFIER.test(p)) refuse(`parameter ${p} is not an identifier`)
	const base = tableBase(query)
	const inner = spec._tag === "GroupBy" ? spec.inner : spec
	const group = spec._tag === "GroupBy" ? Option.some({ target: spec.target, via: spec.via }) : Option.none()
	if (Option.isSome(group))
		for (const path of Object.values(group.value.via))
			for (const step of path.split(".")) if (!IDENTIFIER.test(step)) refuse(`groupBy path ${path}`)

	const fields: Array<WarmField> = []
	const visit = (s: Reducers.Spec): void => {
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
	const keyDdl = keyColumns.map((c) => `${SqlText.quoteIdent(c)} TEXT NOT NULL`)
	const pk = (extra: ReadonlyArray<string> = []) => `PRIMARY KEY (${[...keyColumns, ...extra].map(SqlText.quoteIdent).join(", ")})`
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
				text: `CREATE TABLE ${SqlText.quoteIdent(f.excluded.cands)} (${[...keyDdl, `"cand" TEXT NOT NULL`, `"v" TEXT`, `"at" TIMESTAMPTZ NOT NULL`, pk(["cand"])].join(", ")})`,
				options: {},
			})
			children.push({
				name: f.excluded.revoked,
				text: `CREATE TABLE ${SqlText.quoteIdent(f.excluded.revoked)} (${[...keyDdl, `"cand" TEXT NOT NULL`, `"by" TEXT`, pk(["cand"])].join(", ")})`,
				options: { lww: [byGroup("by", "earliest")] },
			})
			continue
		}
		switch (f.spec._tag) {
			case "Exists":
				mainColumns.push(`${SqlText.quoteIdent(c)} BOOLEAN NOT NULL DEFAULT false`, `${SqlText.quoteIdent(`${c}__by`)} TEXT`)
				lww.push(byGroup(c, "earliest"))
				break
			case "Count":
				mainColumns.push(`${SqlText.quoteIdent(c)} BIGINT NOT NULL DEFAULT 0`)
				counts = true
				break
			case "Sum":
				mainColumns.push(`${SqlText.quoteIdent(c)} NUMERIC NOT NULL DEFAULT 0`, `${SqlText.quoteIdent(`${c}__x`)} BIGINT NOT NULL DEFAULT 0`)
				counts = true
				break
			case "Latest":
			case "First":
				mainColumns.push(`${SqlText.quoteIdent(c)} TEXT`, `${SqlText.quoteIdent(`${c}__by`)} TEXT`)
				lww.push(byGroup(c, f.spec._tag === "First" ? "earliest" : "latest"))
				break
			case "Min":
			case "Max":
				mainColumns.push(`${SqlText.quoteIdent(c)} TEXT`, `${SqlText.quoteIdent(`${c}__r`)} ${f.codec!.rankType!.toUpperCase()}`, `${SqlText.quoteIdent(`${c}__by`)} TEXT`)
				lww.push(byGroup(c, f.spec._tag === "Min" ? "earliest" : "latest", [`${c}__r`]))
				break
			case "Set":
				children.push({
					name: f.setTable!,
					text: `CREATE TABLE ${SqlText.quoteIdent(f.setTable!)} (${[...keyDdl, `"v" TEXT NOT NULL`, `"by" TEXT`, pk(["v"])].join(", ")})`,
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
		Declaration.table(base, Ddl.DdlText(`CREATE TABLE ${SqlText.quoteIdent(base)} (${[...keyDdl, ...mainColumns, pk()].join(", ")})`), mainOptions)
	)
	for (const child of children) items.push(Declaration.table(child.name, Ddl.DdlText(child.text), { comment: `Query ${query.name} kept warm (QL03b).`, ...child.options }))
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

/** The id at the end of `path` from `event`, walking `backlinks`; `undefined` when a step is absent. */
const along = (event: AnyEvent, path: string, fetch: Fetch): Effect.Effect<string | undefined, unknown> =>
	Effect.gen(function* () {
		const steps = path.split(".")
		let at: AnyEvent = event
		for (const [i, step] of steps.entries()) {
			const next = (at.backlinks as Readonly<Record<string, unknown>>)[step]
			if (typeof next !== "string") return undefined
			if (i === steps.length - 1) return next
			const parent = yield* fetch(next)
			if (parent === undefined) return undefined
			at = parent
		}
		return undefined
	})

/** The parameter values an event is selected under: one record per anchored leaf that selects it (deduped). */
const paramKeys = (plan: WarmPlan, event: AnyEvent, fetch: Fetch): Effect.Effect<ReadonlyArray<Intent.Key>, unknown> =>
	Effect.gen(function* () {
		const keys = new Map<string, Intent.Key>()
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
export const intentsOf = (plan: WarmPlan, event: AnyEvent, fetch: Fetch): Effect.Effect<ReadonlyArray<Intent.DataIntent>, unknown> =>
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
		const st = Intent.stamp(event)
		const out: Array<Intent.DataIntent> = []
		for (const params of selected) {
			const keyed = Option.isSome(gk)
			const key: Intent.Key = { ...params, gk: Option.getOrElse(gk, () => "") as string }
			// Revocations: keyed by the candidate, in the revoker's group or (no path) every group.
			for (const f of plan.fields) {
				const x = f.excluded
				if (x === undefined || event.tag !== x.exclusion.revoker) continue
				const cand = (event.backlinks as Readonly<Record<string, unknown>>)[x.exclusion.via]
				if (typeof cand !== "string") continue
				out.push(Intent.upsert(x.revoked, { ...key, cand }, { by: event.id }, st, { group: "by", insert: {}, wins: "earliest" }))
			}
			if (!keyed) continue
			out.push(Intent.insert(plan.table, key, {}, st))
			const add: Record<string, number> = {}
			for (const f of plan.fields) {
				const s = f.spec
				if (!matchesTag(s.tag, event)) continue
				const c = f.column
				const selector = selectorOf(s)
				const value = selector === undefined ? undefined : select(event as unknown as ReducerEvent, selector)
				if (f.excluded !== undefined) {
					out.push(
						Intent.insert(f.excluded.cands, { ...key, cand: event.id }, { v: value === undefined ? null : f.codec!.encode(value), at: event.occurredAt }, st)
					)
					continue
				}
				const group = (set: Intent.Values, wins: "earliest" | "latest", rank?: ReadonlyArray<string | number | boolean | DateTime.Utc>) =>
					out.push(Intent.upsert(plan.table, key, set, st, { group: c, insert: {}, wins, ...(rank === undefined ? {} : { rank }) }))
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
							out.push(Intent.upsert(f.setTable!, { ...key, v: f.codec!.encode(value) }, { by: event.id }, st, { group: "by", insert: {}, wins: "earliest" }))
						break
				}
			}
			// One add vector per event and key (the algebra's precondition).
			if (Object.keys(add).length > 0) out.push(Intent.delta(plan.table, key, add as Intent.AddVector, event.id))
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
			const field =
				selector?.startsWith("payload.") === true ? selector.slice(8) : selector?.startsWith("backlinks.") === true ? selector.slice(10) : undefined
			return {
				tag: s.tag!,
				id: r["cand"] as string,
				occurredAt: timeOf(r["at"]),
				payload: selector?.startsWith("payload.") === true ? { [field!]: value } : {},
				backlinks: selector?.startsWith("backlinks.") === true ? { [field!]: value } : {},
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
			if (Number(row[`${c}__x`] ?? 0) > 0) throw new Reducers.ValueNotInteger("(a source event)", "a non-integer")
			const n = Number(row[c] ?? 0)
			if (!Number.isSafeInteger(n)) throw new Reducers.ValueNotInteger("(the total)", n)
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
	const build = (s: Reducers.Spec): unknown => {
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
							Effect.catchTag("EventNotFound", () => Effect.succeed(undefined))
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
	readonly registry: Registry.Any
	readonly queries: ReadonlyArray<QueryRegistry.AnyQuery>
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
	storageFailureOf(cause, `${operation}: ${cause.message}`)

/** The rows of one parameter key, read from the stored tables in `schema`. */
export const storedRows = (plan: WarmPlan, schema: string, params: unknown) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient
		const want = paramKey(plan, params)
		const where = (alias: string) => Object.keys(want).map((k, i) => `${alias}.${SqlText.quoteIdent(k)} = $${i + 1}`)
		const values = Object.values(want)
		const read = (table: string, alias = "t") =>
			sql.unsafe<Row>(
				`SELECT * FROM ${SqlText.quoteIdent(schema)}.${SqlText.quoteIdent(table)} AS ${alias}${values.length === 0 ? "" : ` WHERE ${where(alias).join(" AND ")}`}`,
				values
			).withoutTransform
		const main = yield* read(plan.table)
		const sets = new Map<number, ReadonlyArray<Row>>()
		const kept = new Map<number, ReadonlyArray<Row>>()
		for (const f of plan.fields) {
			if (f.setTable !== undefined) sets.set(f.index, yield* read(f.setTable))
			if (f.excluded !== undefined) {
				const same = [...plan.params.map((p) => `r.${SqlText.quoteIdent(`p_${p}`)} = c.${SqlText.quoteIdent(`p_${p}`)}`), `r."cand" = c."cand"`, `(r."gk" = c."gk" OR r."gk" = '')`]
				kept.set(
					f.index,
					yield* sql.unsafe<Row>(
						`SELECT c.* FROM ${SqlText.quoteIdent(schema)}.${SqlText.quoteIdent(f.excluded.cands)} AS c WHERE ${[...where("c"), `NOT EXISTS (SELECT 1 FROM ${SqlText.quoteIdent(schema)}.${SqlText.quoteIdent(f.excluded.revoked)} AS r WHERE ${same.join(" AND ")})`].join(" AND ")}`,
						values
					).withoutTransform
				)
			}
		}
		return { main, sets, kept } satisfies WarmRows
	})

/**
 * Reads a projector's checkpoint (the last sequence its tables include), if it has one: none before a setup made the
 * checkpoint table. Once the table is seen, it is not looked for again.
 */
const checkpointReader = (schema: string, projectorId: string) => {
	const table = `${SqlText.quoteIdent(schema)}.projection_checkpoints`
	let present = false
	return Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient
		if (!present) {
			const [found] = yield* sql.unsafe<{ readonly present: boolean }>(`SELECT to_regclass($1) IS NOT NULL AS present`, [table])
				.withoutTransform
			if (found?.present !== true) return Option.none<number>()
			present = true
		}
		const rows = yield* sql.unsafe<{ readonly n: string | number }>(
			`SELECT last_sequence_number AS n FROM ${table} WHERE projection_id = $1`,
			[projectorId]
		).withoutTransform
		return rows[0] === undefined ? Option.none<number>() : Option.some(Number(rows[0].n))
	})
}

/**
 * A plan's stored answer when its projector's checkpoint is exactly `frontier`'s sequence, read before and after the
 * rows (a batch committed in between: `None`).
 */
const readStored = (
	plan: WarmPlan,
	schema: string,
	checkpoint: Effect.Effect<Option.Option<number>, SqlError.SqlError, SqlClient.SqlClient>,
	params: unknown,
	frontier: Position
) => {
	const seq = Option.map(decodePosition(frontier), (p) => p.seq)
	if (Option.isNone(seq)) return Effect.succeed(Option.none())
	return Effect.gen(function* () {
		if (!Option.contains(yield* checkpoint, seq.value)) return Option.none()
		const rows = yield* storedRows(plan, schema, params)
		if (!Option.contains(yield* checkpoint, seq.value)) return Option.none()
		return Option.some(answerFrom(plan, rows))
	}).pipe(Effect.mapError(storageError("WarmFolds.read")))
}

/**
 * `WarmFolds` over a warm projector's stored tables: a query it keeps is
 * answered from its rows when the projector's checkpoint is exactly the
 * frontier's sequence, read before and after the rows (a batch committed in
 * between: `None`, and the next engine answers). Before the projector's setup
 * made its checkpoint table, every read is `None`.
 */
export const reads = (warm: WarmProjector): Layer.Layer<WarmFolds, never, SqlClient.SqlClient> =>
	Layer.effect(
		WarmFolds,
		Effect.map(SqlClient.SqlClient, (sql) => {
			const byQuery = new Map(warm.plans.map((p) => [p.query.name, p]))
			const checkpoint = checkpointReader(warm.spec.schema, warm.spec.id)
			return {
				read: (query: QueryRegistry.AnyQuery, params: unknown, frontier: Position) => {
					const plan = byQuery.get(query.name)
					if (plan === undefined || plan.query !== query) return Effect.succeed(Option.none())
					return readStored(plan, warm.spec.schema, checkpoint, params, frontier).pipe(
						Effect.provideService(SqlClient.SqlClient, sql)
					)
				},
			}
		})
	)

// ============================================================================
// The layer: the model's warm queries, kept by their policies
// ============================================================================

/**
 * Options of {@link layer}.
 *
 * @since 0.1.0
 * @public
 */
export interface LayerOptions {
	/** The schema the warm tables and their projectors' checkpoints are kept in. */
	readonly schema: string
	/** Events each projector reads and commits at a time (1,000 by default). */
	readonly batchSize?: number
}

/**
 * How often an idle warm projector moves its checkpoint to the store's head. A warm table answers only at the exact
 * frontier asked for, so after events its queries do not read, the checkpoint follows the head this closely.
 */
const IDLE_TICK: Duration.Duration = Duration.millis(250)

/** How often a `warmOnActivity` projector's watch looks at its run's phase and its last read. */
const WATCH_TICK: Duration.Duration = Duration.millis(50)

/** How long a declared query's read waits for its projector's first checkpoint (its setup) before it fails. */
const FIRST_CHECKPOINT: Duration.Duration = Duration.seconds(30)

/**
 * How many times a declared query's read runs inside a caller's transaction before it gives up: each pass whose
 * checkpoint moved is read again, after {@link IN_TRANSACTION_BACKOFF} times the pass number.
 */
const IN_TRANSACTION_PASSES = 10

/** The wait after the first pass whose checkpoint moved; the n-th waits n times as long. */
const IN_TRANSACTION_BACKOFF: Duration.Duration = Duration.millis(20)

/** What `Projector.query` leaves on a declared query for the layer: the projector to keep, and the read. */
interface DeclaredRead {
	readonly projector: BuiltRuntimeProjector
	readonly read: (params: unknown) => Effect.Effect<unknown, unknown, SqlClient.SqlClient>
}

/** The projector and read of a query `Projector.query` made, or `undefined` for another query. */
const declaredReadOf = (query: object): DeclaredRead | undefined =>
	(query as { readonly [key: symbol]: DeclaredRead | undefined })[Symbol.for("@causalog/projection-postgres/Projector.query")]

/**
 * A declared query's answer and its projector's checkpoint, read in one read-only, repeatable-read transaction (inside
 * a caller's transaction, before and after the rows until the two agree): the answer is the tables' as of that
 * checkpoint. It first waits for the projector's setup to make a checkpoint. A SQL
 * failure of the read (or a `StorageFailure` it fails with) is a `StorageFailure`; another failure is a defect.
 */
const readDeclared = (name: string, keeper: Keeper, read: DeclaredRead["read"], params: unknown) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient
		yield* keeper.checkpoint.pipe(
			Effect.mapError(storageError("Warm.layer")),
			Effect.flatMap((cp) => (Option.isSome(cp) ? Effect.void : Effect.fail("none" as const))),
			Effect.retry({ while: (e) => e === "none", schedule: Schedule.spaced(WATCH_TICK) }),
			Effect.timeoutOrElse({
				duration: FIRST_CHECKPOINT,
				orElse: () =>
					Effect.fail(
						storageFailureOf(undefined, `Warm.layer: the projector of "${name}" made no checkpoint in ${Duration.format(FIRST_CHECKPOINT)}`)
					),
			}),
			Effect.mapError((e) => (e === "none" ? storageFailureOf(undefined, `Warm.layer: no checkpoint for "${name}"`) : e))
		)
		// Inside a caller's transaction on this client the isolation level is the caller's, and a nested one would be a
		// savepoint, which cannot set it: read the checkpoint before and after the rows instead, again until they agree
		// (every batch the projector commits moves its checkpoint with its rows).
		const inTransaction = Option.isSome(yield* Effect.serviceOption(sql.transactionService))
		const answer = inTransaction
			? Effect.gen(function* () {
					for (let pass = 1; pass <= IN_TRANSACTION_PASSES; pass++) {
						const before = Option.getOrThrow(yield* keeper.checkpoint)
						const value = yield* read(params)
						const after = Option.getOrThrow(yield* keeper.checkpoint)
						if (before === after) return { value, checkpoint: before }
						yield* Effect.sleep(Duration.times(IN_TRANSACTION_BACKOFF, pass))
					}
					return yield* Effect.fail(
						storageFailureOf(
							undefined,
							`Queries.run ${name}: inside the caller's transaction, the projector's checkpoint moved during each of ${IN_TRANSACTION_PASSES} reads; run it outside the transaction, or in a repeatable-read one`
						)
					)
				})
			: sql.withTransaction(
					Effect.gen(function* () {
						yield* sql.unsafe("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
						const checkpoint = Option.getOrThrow(yield* keeper.checkpoint)
						const value = yield* read(params)
						return { value, checkpoint }
					})
				)
		return yield* answer.pipe(
			Effect.catch((e) =>
				SqlError.isSqlError(e)
					? Effect.fail(storageError(`Queries.run ${name}`)(e))
					: isStorageFailure(e)
						? Effect.fail(e)
						: Effect.die(e)
			)
		)
	})

/** How often the layer sets each warm query's freshness gauges between calls of {@link health}, which set them too. */
const HEALTH_TICK: Duration.Duration = Duration.seconds(1)

/** What the layer needs: the database of the warm tables, and the store the projectors read. */
type LayerRequirements = SqlClient.SqlClient | EventStoreReader | Sequenced

/**
 * The id of the projector that keeps `plan`'s tables. It is named after the plan's main table, which is named after
 * the query's name and fingerprint: a query whose fold, sources or policy's kind change (not its `idle`) gets a new
 * table and a new projector, which replays from the start, while its old checkpoint and tables are left as they were.
 */
const projectorIdOf = (plan: WarmPlan): string => `warm_${plan.table}`

/**
 * The runtime spec of the projector that keeps one warm query's tables: the same for {@link layer} and
 * {@link projectors}, so the setup either records is the other's too. Its freshness is the policy's, as a tier.
 */
const keptSpec = (
	model: Model.Model,
	plan: WarmPlan,
	policy: Materialize.WarmOnActivity | Materialize.AlwaysWarm,
	options: { readonly schema: string; readonly batchSize?: number | undefined }
): RuntimeSpec => ({
	...projector({
		id: projectorIdOf(plan),
		schema: options.schema,
		registry: model.events,
		queries: [plan.query],
		...(options.batchSize === undefined ? {} : { batchSize: options.batchSize }),
	}).spec,
	freshness: Freshness.Freshness.of(Materialize.freshnessOf(policy)),
})

/** One projector, as the layer runs it: a warm query's own, or a declared projector its queries share. */
interface Keeper {
	/** The tags the projector takes: an event of another tag is no lag. */
	readonly tags: ReadonlyArray<string>
	/**
	 * Whether the projector is kept now: always for `alwaysWarm`; for `warmOnActivity`, unless it was never started or
	 * its idle watch stopped it. A run that ended on its own is still kept: its table falls behind until a read.
	 */
	readonly kept: Effect.Effect<boolean>
	/** The projector's checkpoint. */
	readonly checkpoint: Effect.Effect<Option.Option<number>, SqlError.SqlError, SqlClient.SqlClient>
	/** Records a read, and starts the projector when it is not running (never started, stopped idle, or ended). */
	readonly touch: Effect.Effect<void>
}

/** One query the layer keeps, and its freshness requirement. */
interface Kept {
	readonly query: string
	/** The query's freshness requirement. */
	readonly requirement: Duration.Duration
	readonly keeper: Keeper
}

/** A run of a projector, told apart from the runs before it. */
interface RunOf {
	readonly fiber: Fiber.Fiber<void, unknown>
}

/**
 * Keeps one query's projector. It runs from the first {@link Kept.touch} (at once for `alwaysWarm`) and, once it ends
 * on its own (a poisoned event), from the next touch again. With `idle`, a watch stops it when `idle` passes with no
 * touch, in standby (another process holds the lease) as when live; the time spent in setup or replay does not count.
 */
const keep = (
	projector: BuiltRuntimeProjector,
	idle: Option.Option<Duration.Duration>,
	scope: Scope.Scope,
	context: Context.Context<LayerRequirements>
): Effect.Effect<Keeper> =>
	Effect.gen(function* () {
		const lock = yield* Semaphore.make(1)
		const lastTouch = yield* Ref.make(0)
		const running = yield* Ref.make<Option.Option<RunOf>>(Option.none())
		/** The run being stopped: the next one waits for it, so the two never hold the lease together. */
		const stopping = yield* Ref.make<Option.Option<Fiber.Fiber<void, unknown>>>(Option.none())
		/** Whether no run is wanted: before the first touch of a `warmOnActivity` query, and after its watch stopped it. */
		const idleStopped = yield* Ref.make(Option.isSome(idle))

		/** Whether `run` is still the current run. */
		const isCurrent = (run: RunOf) => Effect.map(Ref.get(running), (r) => Option.isSome(r) && r.value === run)

		const watch = (run: RunOf, idleMillis: number): Effect.Effect<void> =>
			Effect.gen(function* () {
				let busyAt = yield* Clock.currentTimeMillis
				while (yield* isCurrent(run)) {
					const now = yield* Clock.currentTimeMillis
					const phase = (yield* SubscriptionRef.get(projector.status)).phase
					if (phase === "setup" || phase === "replaying") busyAt = now
					if (Math.max(busyAt, yield* Ref.get(lastTouch)) + idleMillis <= now) {
						const stop = yield* lock.withPermit(
							Effect.gen(function* () {
								if (!(yield* isCurrent(run))) return false
								if ((yield* Ref.get(lastTouch)) + idleMillis > (yield* Clock.currentTimeMillis)) return false
								yield* Ref.set(running, Option.none())
								yield* Ref.set(stopping, Option.some(run.fiber))
								yield* Ref.set(idleStopped, true)
								return true
							})
						)
						if (stop) return yield* Fiber.interrupt(run.fiber)
					}
					yield* Effect.sleep(WATCH_TICK)
				}
			})

		/**
		 * Starts a run, under the lock. It waits for a run being stopped, and clears itself when it ends. Not
		 * interruptible, so a cancelled read cannot leave a run that `running` does not know.
		 */
		const start = Effect.uninterruptibleMask((restore) => Effect.gen(function* () {
			const before = yield* Ref.getAndSet(stopping, Option.none())
			const ended = yield* Deferred.make<RunOf>()
			const body = Effect.gen(function* () {
				if (Option.isSome(before)) yield* Fiber.await(before.value)
				yield* Effect.exit(Effect.provide(projector.run, context))
			}).pipe(
				Effect.ensuring(
					Effect.flatMap(Deferred.await(ended), (run) =>
						lock.withPermit(Ref.update(running, (r) => (Option.isSome(r) && r.value === run ? Option.none() : r)))
					)
				)
			)
			const run: RunOf = { fiber: yield* Effect.forkIn(restore(body), scope) }
			yield* Deferred.succeed(ended, run)
			yield* Ref.set(running, Option.some(run))
			yield* Ref.set(idleStopped, false)
			if (Option.isSome(idle)) yield* Effect.forkIn(restore(watch(run, Duration.toMillis(idle.value))), scope)
		}))

		const touch = Effect.gen(function* () {
			yield* Ref.set(lastTouch, yield* Clock.currentTimeMillis)
			if (Option.isSome(yield* Ref.get(running))) return
			yield* lock.withPermit(Effect.flatMap(Ref.get(running), (r) => (Option.isSome(r) ? Effect.void : start)))
		})

		if (Option.isNone(idle)) yield* touch
		const kept = Effect.map(Ref.get(idleStopped), (stopped) => !stopped)
		return {
			tags: projector.eventTags,
			kept,
			checkpoint: checkpointReader(projector.schema, projector.id),
			touch,
		}
	})

/**
 * Keeps the warm tables of `model`'s queries that ask for one, and answers those queries from them: `Queries.run`,
 * given this layer, reads a warm query's answer from its table when the table is exactly at the frontier asked for,
 * and falls back to the other engines (fold cache, reducer SQL, the fold) when it is not.
 *
 * Each warm query has its own projector, named after the query's name and fingerprint: a query whose fold, sources or
 * policy's kind change in a later deployment (a new `idle` does not count) gets new tables, which its new projector
 * fills from the start. The old tables and their checkpoint stay in `schema`, unread, until someone drops them.
 *
 * - A `Materialize.alwaysWarm()` query's projector runs for as long as the layer does.
 * - A `Materialize.warmOnActivity({ idle })` query's projector starts on the query's first read (which the other
 *   engines answer while it catches up) and stops when `idle` passes with no read; the next read starts it again,
 *   from where it stopped.
 * - A projector that ends on its own (an event its handlers cannot write, logged as it stops) starts again on the
 *   query's next read.
 * - A `Materialize.lazy()` query, or one with no policy, keeps no table. So does a query whose fold has no warm table
 *   (a `list` of a function, a `reduce`): the layer logs a warning naming it, and the other engines answer it.
 *
 * The layer also reports each warm query's freshness against its policy's `freshness` (5 seconds by default): it
 * provides {@link WarmHealth}, which {@link health} reads, and sets the gauges `causalog_query_lag_ratio` and
 * `causalog_query_health`, tagged `query`, every second.
 *
 * The tables and the projectors' checkpoints are in `schema`, which must exist. Each projector runs under its lease,
 * so several processes with this layer share the work: one keeps a given projector at a time. The leases are held on
 * one connection: the process's lease session when it provides one, else the layer's own. Not for a function host,
 * which cannot hold a lease.
 *
 * **Example** (Keeping the catalogue's size warm)
 *
 * ```ts
 * import { PgClient } from "@effect/sql-pg"
 * import { Config, Effect, Layer } from "effect"
 * import { Materialize, Model, Queries } from "causalog"
 * import { Postgres } from "@causalog/postgres"
 * import { Warm } from "@causalog/projection-postgres"
 * import { Filter, library, Query } from "./library.js"
 *
 * const CatalogueSize = Query.make("CatalogueSize", {
 *   description: "How many books the catalogue holds.",
 *   params: {},
 *   sources: () => Filter.tag("BookAdded"),
 *   fold: (f) => f.count(),
 *   materialize: Materialize.alwaysWarm(),
 * })
 * const Catalogue = Model.make("Catalogue", { events: library, commands: [], queries: [CatalogueSize] })
 *
 * const Database = PgClient.layerConfig({ url: Config.Redacted("DATABASE_URL") })
 * const Store = Postgres.layer(library, { tableName: "library_events" })
 * // The warm tables in the `warm` schema, read by every `Queries.run` the program provides it to.
 * const Live = Warm.layer(Catalogue, { schema: "warm" }).pipe(Layer.provideMerge(Store), Layer.provideMerge(Database))
 *
 * export const program = Queries.run(CatalogueSize, {}).pipe(Effect.provide(Live))
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const layer = (
	model: Model.Model,
	options: LayerOptions
): Layer.Layer<WarmFolds | WarmHealth, never, LayerRequirements> =>
	Layer.effectContext(
		Effect.gen(function* () {
			const scope = yield* Effect.scope
			const given = yield* Effect.context<LayerRequirements>()
			const sql = Context.get(given, SqlClient.SqlClient)
			/** Each warm query's projector and plan, by the query's name. */
			const warmKept = new Map<string, { readonly plan: WarmPlan; readonly keeper: Keeper }>()
			/** Each declared query's projector and read, by the query's name. */
			const declaredKept = new Map<string, { readonly query: QueryRegistry.AnyQuery; readonly keeper: Keeper; readonly read: DeclaredRead["read"] }>()
			/** Every kept query, in the model's order, for its freshness. */
			const kept: Array<Kept> = []
			let context = given
			/** The process's lease session, or the layer's own, made before the first projector. */
			const leased = Effect.gen(function* () {
				if (kept.length === 0 && Option.isNone(yield* Effect.serviceOption(LeaseSession))) {
					const session = yield* Effect.provideService(makeSession(), SqlClient.SqlClient, sql)
					context = Context.add(given, LeaseSession, session) as Context.Context<LayerRequirements>
				}
			})
			const idleOf = (policy: Materialize.WarmOnActivity | Materialize.AlwaysWarm) =>
				policy._tag === "WarmOnActivity" ? Option.some(policy.idle) : Option.none()

			// A declared projector keeps its own id and tables: one run for every query over it, `alwaysWarm` when any
			// of them asks so, else `warmOnActivity` with the shortest `idle`.
			const declaredBy = new Map<
				string,
				{
					readonly projector: BuiltRuntimeProjector
					readonly policies: Array<Materialize.WarmOnActivity | Materialize.AlwaysWarm>
					readonly first: QueryRegistry.AnyQuery
				}
			>()
			for (const query of model.queries) {
				const declared = declaredReadOf(query)
				const policy = query.materialize
				if (declared === undefined || policy === undefined || policy._tag === "Lazy") continue
				const one = declaredBy.get(declared.projector.id) ?? { projector: declared.projector, policies: [], first: query }
				// Two declarations under one id: the layer keeps the first, and answers the second from its tables.
				if (JSON.stringify(one.first.declared?.declaration) !== JSON.stringify(query.declared?.declaration))
					yield* Effect.logWarning(
						`Warm.layer: ${query.name} and ${one.first.name} declare different projectors with the id "${declared.projector.id}"; the layer keeps the one ${one.first.name} declares`
					)
				one.policies.push(policy)
				declaredBy.set(declared.projector.id, one)
			}
			const declaredKeepers = new Map<string, Keeper>()

			for (const query of model.queries) {
				const policy = query.materialize
				if (policy === undefined || policy._tag === "Lazy") continue
				const declared = declaredReadOf(query)
				if (declared !== undefined) {
					let keeper = declaredKeepers.get(declared.projector.id)
					if (keeper === undefined) {
						const { projector, policies } = declaredBy.get(declared.projector.id)!
						const idles = policies.map(idleOf)
						const idle = idles.some(Option.isNone)
							? Option.none<Duration.Duration>()
							: Option.some(idles.map((i) => Option.getOrThrow(i)).reduce((a, b) => Duration.min(a, b)))
						yield* leased
						const built = Runtime.make({ ...projector.spec, idleTick: IDLE_TICK })
						keeper = yield* keep(built, idle, scope, context)
						declaredKeepers.set(declared.projector.id, keeper)
					}
					declaredKept.set(query.name, { query, keeper, read: declared.read })
					kept.push({ query: query.name, requirement: Materialize.freshnessOf(policy), keeper })
					continue
				}
				const analysis = analyse(query)
				if (analysis._tag === "NotWarmable") {
					yield* Effect.logWarning(
						`Warm.layer: ${analysis.query} keeps no warm table (${analysis.reason}); its other engines answer it`
					)
					continue
				}
				yield* leased
				const built = Runtime.make({ ...keptSpec(model, analysis.plan, policy, options), idleTick: IDLE_TICK })
				const keeper = yield* keep(built, idleOf(policy), scope, context)
				warmKept.set(query.name, { plan: analysis.plan, keeper })
				kept.push({ query: query.name, requirement: Materialize.freshnessOf(policy), keeper })
			}

			const store = { reader: Context.get(given, EventStoreReader), sequenced: Context.get(given, Sequenced) }
			const setGauges = yield* QueryFreshness.makeGauges
			/** One kept query's freshness, with its gauges set from the same reading. */
			const readOne = (one: Kept) =>
				Effect.gen(function* () {
					const checkpoint = yield* one.keeper.checkpoint.pipe(Effect.mapError(storageError("Warm.health")))
					// A `warmOnActivity` query whose watch stopped its projector is answered at the head by its other engines.
					const { lag, at } = (yield* one.keeper.kept)
						? yield* QueryFreshness.lagOf(store, Option.getOrElse(checkpoint, () => 0), one.keeper.tags)
						: { lag: Duration.zero, at: yield* Clock.currentTimeMillis }
					const ratio = QueryFreshness.ratioOf(lag, one.requirement)
					yield* setGauges(one.query, ratio, at)
					return {
						query: one.query,
						lag,
						requirement: one.requirement,
						ratio,
						health: QueryFreshness.healthOf(ratio),
					} satisfies QueryHealth
				}).pipe(Effect.provideService(SqlClient.SqlClient, sql))
			const readHealth = Effect.forEach(kept, readOne, { concurrency: 4 })
			if (kept.length > 0)
				yield* Effect.forkIn(
					Effect.repeat(
						QueryFreshness.eachApart(kept.map((one) => ({ query: one.query, reading: readOne(one) }))),
						Schedule.spaced(HEALTH_TICK)
					),
					scope
				)

			const folds = {
				read: (query: QueryRegistry.AnyQuery, params: unknown, frontier: Position) => {
					const one = warmKept.get(query.name)
					if (one === undefined || one.plan.query !== query) return Effect.succeed(Option.none())
					return one.keeper.touch.pipe(
						Effect.andThen(readStored(one.plan, options.schema, one.keeper.checkpoint, params, frontier)),
						Effect.provideService(SqlClient.SqlClient, sql)
					)
				},
				declared: (query: QueryRegistry.AnyQuery, params: unknown) => {
					const one = declaredKept.get(query.name)
					if (one === undefined || one.query !== query) return Effect.succeed(Option.none())
					return one.keeper.touch.pipe(
						Effect.andThen(readDeclared(query.name, one.keeper, one.read, params)),
						Effect.map(Option.some),
						Effect.provideService(SqlClient.SqlClient, sql)
					)
				},
			}
			return Context.make(WarmFolds, folds).pipe(Context.add(WarmHealth, { health: readHealth }))
		})
	)

// ============================================================================
// Without a lease: the warm queries a drain keeps, and the old tables
// ============================================================================

/**
 * A warm query's projector as a drain steps it: the query's name and its catch-up unit, which a drain (`Drain.run`
 * of `@causalog/projection-hosting`) or a backfill (`Backfill.run`) steps, without a lease.
 *
 * @since 0.1.0
 * @public
 */
export interface QueryProjector {
	/** The query whose warm tables the unit keeps. */
	readonly query: string
	/** Its catch-up unit: its id is `warm_` and the query's main table, its freshness the policy's. */
	readonly catchUp: CatchUpUnit<string>
}

/**
 * Options of {@link projectors}.
 *
 * @since 0.1.0
 * @public
 */
export interface ProjectorsOptions {
	/** The schema the warm tables and their projectors' checkpoints are kept in, as the {@link layer}'s. */
	readonly schema: string
}

/**
 * The projector of each of `model`'s `Materialize.alwaysWarm()` queries, as a unit a drain steps: for a function
 * host, which holds no lease, so {@link layer} cannot keep its warm tables. A drain run (`Drain.run` of
 * `@causalog/projection-hosting`) steps each unit to the store's head, and a backfill (`Backfill.run`) sets them up and
 * fills them at deploy.
 *
 * Each unit's freshness is its query's policy's, as a tier: 1 second or less is `INTERACTIVE`, the default 5 seconds
 * `NEAR`. A drain's step takes up to the tier's `maxBatch` events. The unit's tables, checkpoint and setup are the
 * ones {@link layer} keeps on the same `schema`, so a process with the layer takes them over as they are, and the
 * other way round.
 *
 * A `Materialize.warmOnActivity()` query is not among them (its projector runs while the query is read, which a drain
 * does not see), nor a `Materialize.lazy()` query, one with no policy, or one whose fold has no warm table. Nor is a
 * query a declared projector answers (`Projector…query(…)`): its projector keeps its own id and tables, and a drain
 * steps it as the declared projector it is.
 *
 * **Example** (Keeping the catalogue's size warm from a drain)
 *
 * ```ts
 * import { Materialize, Model } from "causalog"
 * import { Warm } from "@causalog/projection-postgres"
 * import { Filter, library, Query } from "./library.js"
 *
 * const CatalogueSize = Query.make("CatalogueSize", {
 *   description: "How many books the catalogue holds.",
 *   params: {},
 *   sources: () => Filter.tag("BookAdded"),
 *   fold: (f) => f.count(),
 *   materialize: Materialize.alwaysWarm({ freshness: "1 second" }),
 * })
 * const Catalogue = Model.make("Catalogue", { events: library, commands: [], queries: [CatalogueSize] })
 *
 * // One unit, INTERACTIVE, for the drain's `units` beside the declared projectors'.
 * export const units = Warm.projectors(Catalogue, { schema: "warm" }).map((p) => p.catchUp)
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const projectors = (model: Model.Model, options: ProjectorsOptions): ReadonlyArray<QueryProjector> =>
	model.queries.flatMap((query) => {
		const policy = query.materialize
		if (policy === undefined || policy._tag !== "AlwaysWarm" || declaredReadOf(query) !== undefined) return []
		const analysis = analyse(query)
		if (analysis._tag === "NotWarmable") return []
		const built = Runtime.make(keptSpec(model, analysis.plan, policy, options))
		return [{ query: query.name, catchUp: built.catchUp }]
	})

/**
 * An old generation of a warm query, as {@link leftovers} lists it: the projector that kept it, and its tables.
 *
 * @since 0.1.0
 * @public
 */
export interface Leftover {
	/** The projector's id: `warm_` and its main table. */
	readonly projector: string
	/** Its tables (and views) in the schema, main first. */
	readonly tables: ReadonlyArray<string>
}

/** The prefix of every warm projector's id: `warm_` and the main table's `w_`. */
const WARM_ID = /^warm_(w_[a-z0-9_]+)$/

/** The main table of a warm projector, from its id; none for any other projector. */
const mainTableOf = (projectorId: string): Option.Option<string> =>
	Option.fromNullishOr(WARM_ID.exec(projectorId)?.[1])

/** The ids of every projector with a row in `schema`'s bookkeeping table `table`, when it is there. */
const idsIn = (sql: SqlClient.SqlClient, schema: string, table: string) =>
	Effect.gen(function* () {
		const qualified = `${SqlText.quoteIdent(schema)}.${SqlText.quoteIdent(table)}`
		const [found] = yield* sql.unsafe<{ readonly present: boolean }>(`SELECT to_regclass($1) IS NOT NULL AS present`, [qualified])
			.withoutTransform
		if (found?.present !== true) return []
		const rows = yield* sql.unsafe<{ readonly id: string }>(`SELECT projection_id AS id FROM ${qualified}`).withoutTransform
		return rows.map((r) => r.id)
	})

/** The relations of `schema` a warm projector's main table `main` names: itself and `main__…`, main first. */
const relationsOf = (sql: SqlClient.SqlClient, schema: string, main: string) =>
	Effect.map(
		sql.unsafe<{ readonly name: string; readonly kind: string }>(
			`SELECT c.relname AS name, c.relkind::text AS kind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
			 WHERE n.nspname = $1 AND c.relkind IN ('r', 'p', 'v', 'm') AND (c.relname = $2 OR starts_with(c.relname, $3))`,
			[schema, main, `${main}__`]
		).withoutTransform,
		(rows) => [...rows].sort((a, b) => (a.name === main ? -1 : b.name === main ? 1 : compareCodePoints(a.name, b.name)))
	)

/** What a warm query's main table's comment says, and nothing else's: how a warm generation is told apart. */
const WARM_COMMENT = "Query % kept warm (QL03b)%"

/**
 * Whether `main` in `schema` is a warm query's main table: its comment (on the table, or on its base table when it
 * keeps tombstones) is the one a warm plan declares. A declared projector whose id looks like a warm one does not
 * pass.
 */
const isWarmGeneration = (sql: SqlClient.SqlClient, schema: string, main: string) =>
	Effect.map(
		sql.unsafe<{ readonly warm: boolean }>(
			`SELECT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
			 WHERE n.nspname = $1 AND c.relname IN ($2, $3) AND obj_description(c.oid, 'pg_class') LIKE $4) AS warm`,
			[schema, main, `${main}__rows`, WARM_COMMENT]
		).withoutTransform,
		(rows) => rows[0]?.warm === true
	)

/** The warm projectors `model` keeps: every warmable query with a warm policy. */
const currentIds = (model: Model.Model): ReadonlySet<string> =>
	new Set(
		model.queries.flatMap((query) => {
			if (query.materialize === undefined || query.materialize._tag === "Lazy" || declaredReadOf(query) !== undefined) return []
			const analysis = analyse(query)
			return analysis._tag === "Warmable" ? [projectorIdOf(analysis.plan)] : []
		})
	)

/**
 * The old generations of warm tables in `schema` that `model` no longer keeps, and changes nothing. A warm query
 * whose fold, sources or policy's kind change gets new tables and a new projector (see {@link layer}); its old
 * tables, checkpoint and setup record stay, unread. Each is listed here, with its projector's id and its tables, for
 * {@link drop}.
 *
 * Every warm projector with a checkpoint or a setup record in `schema` that is not one of `model`'s warm queries is
 * listed, so the schema should be the warm tables' of this model alone. A generation is recognised by its main
 * table, which a warm query's plan declares and comments, so a declared projector in the same schema is never
 * listed, even one whose id starts `warm_`; nor is a generation whose tables are gone.
 *
 * **Example** (Listing the warm tables the catalogue left)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Materialize, Model } from "causalog"
 * import { Warm } from "@causalog/projection-postgres"
 * import { Filter, library, Query } from "./library.js"
 *
 * const CatalogueSize = Query.make("CatalogueSize", {
 *   description: "How many books the catalogue holds.",
 *   params: {},
 *   sources: () => Filter.tag("BookAdded"),
 *   fold: (f) => f.count(),
 *   materialize: Materialize.alwaysWarm(),
 * })
 * const Catalogue = Model.make("Catalogue", { events: library, commands: [], queries: [CatalogueSize] })
 *
 * // Under a SqlClient: one line per old generation.
 * export const report = Warm.leftovers(Catalogue, { schema: "warm" }).pipe(
 *   Effect.map((all) => all.map((l) => `${l.projector}: ${l.tables.join(", ")}`))
 * )
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const leftovers = (
	model: Model.Model,
	options: { readonly schema: string }
): Effect.Effect<ReadonlyArray<Leftover>, StorageFailure, SqlClient.SqlClient> =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient
		const current = currentIds(model)
		const recorded = [
			...(yield* idsIn(sql, options.schema, "projection_setup")),
			...(yield* idsIn(sql, options.schema, "projection_checkpoints")),
		]
		const candidates = [...new Set(recorded)].filter((id) => !current.has(id) && Option.isSome(mainTableOf(id)))
		const old = yield* Effect.filter(candidates.sort(compareCodePoints), (id) =>
			isWarmGeneration(sql, options.schema, Option.getOrThrow(mainTableOf(id)))
		)
		return yield* Effect.forEach(old, (projector) =>
			Effect.map(relationsOf(sql, options.schema, Option.getOrThrow(mainTableOf(projector))), (rows) => ({
				projector,
				tables: rows.map((r) => r.name),
			}))
		)
	}).pipe(Effect.mapError(storageError("Warm.leftovers")))

/**
 * Drops an old generation of warm tables that {@link leftovers} listed: its tables, its checkpoint, its setup record
 * and its passed-event records, in one transaction. Dropping one already dropped succeeds and does nothing.
 *
 * It takes no lease, and does not wait on one. So drop a generation only once no process runs the model that kept
 * it, as a deploy does one deploy after the query changed. A process still on the old model (a deploy that has not
 * finished) goes on answering the query, from its other engines while its tables are gone, but it rebuilds them: its
 * projector's next write fails on the missing table and ends the projector, the query's next read starts it again,
 * and its setup creates the tables, checkpoint and setup record anew and refills them from the start. The generation
 * is then listed again.
 *
 * Only a warm query's tables are dropped: an entry naming any other projector (one whose main table is not a warm
 * plan's, even with an id that starts `warm_`) fails with a `StorageFailure` and drops nothing.
 *
 * **Example** (Dropping what the catalogue left)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Materialize, Model } from "causalog"
 * import { Warm } from "@causalog/projection-postgres"
 * import { Filter, library, Query } from "./library.js"
 *
 * const CatalogueSize = Query.make("CatalogueSize", {
 *   description: "How many books the catalogue holds.",
 *   params: {},
 *   sources: () => Filter.tag("BookAdded"),
 *   fold: (f) => f.count(),
 *   materialize: Materialize.alwaysWarm(),
 * })
 * const Catalogue = Model.make("Catalogue", { events: library, commands: [], queries: [CatalogueSize] })
 *
 * // Under a SqlClient, once every process runs this model.
 * export const tidy = Warm.leftovers(Catalogue, { schema: "warm" }).pipe(
 *   Effect.flatMap((all) => Effect.forEach(all, (leftover) => Warm.drop(leftover, { schema: "warm" })))
 * )
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const drop = (
	leftover: Leftover,
	options: { readonly schema: string }
): Effect.Effect<void, StorageFailure, SqlClient.SqlClient> =>
	Option.match(mainTableOf(leftover.projector), {
		onNone: () =>
			Effect.fail(
				storageFailureOf(
					new Error(`not a warm projector: ${leftover.projector}`),
					`Warm.drop: ${leftover.projector} is not a warm query's projector; its tables are not dropped`
				)
			),
		onSome: (main) =>
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient
				const schema = SqlText.quoteIdent(options.schema)
				yield* sql.withTransaction(
					Effect.gen(function* () {
						const relations = yield* relationsOf(sql, options.schema, main)
						const recorded = yield* Effect.map(
							Effect.forEach(["projection_checkpoints", "projection_setup", UNDECODABLE_TABLE], (table) =>
								idsIn(sql, options.schema, table)
							),
							(lists) => lists.some((ids) => ids.includes(leftover.projector))
						)
						// Nothing of it is left: a second drop. Anything else must be a warm query's generation.
						if (relations.length === 0 && !recorded) return
						if (!(yield* isWarmGeneration(sql, options.schema, main)))
							return yield* Effect.fail(
								storageFailureOf(
									new Error(`not a warm generation: ${leftover.projector}`),
									`Warm.drop: ${leftover.projector} is not a warm query's projector (its main table ${main} is not a warm plan's); nothing is dropped`
								)
							)
						// Views first: a tombstoned table's view reads its base table.
						for (const kind of ["v", "m", "r", "p"]) {
							const names = relations.filter((r) => r.kind === kind).map((r) => `${schema}.${SqlText.quoteIdent(r.name)}`)
							if (names.length === 0) continue
							const what = kind === "v" ? "VIEW" : kind === "m" ? "MATERIALIZED VIEW" : "TABLE"
							yield* sql.unsafe(`DROP ${what} IF EXISTS ${names.join(", ")} CASCADE`).withoutTransform
						}
						for (const table of ["projection_checkpoints", "projection_setup", UNDECODABLE_TABLE])
							if ((yield* idsIn(sql, options.schema, table)).includes(leftover.projector))
								yield* sql.unsafe(`DELETE FROM ${schema}.${SqlText.quoteIdent(table)} WHERE projection_id = $1`, [
									leftover.projector,
								]).withoutTransform
					})
				)
			}).pipe(Effect.mapError((e) => (isStorageFailure(e) ? e : storageError("Warm.drop")(e)))),
	})

// ============================================================================
// Freshness per query
// ============================================================================

/**
 * One warm query's freshness, as {@link health} reads it.
 *
 * - `lag`: how long ago the oldest event its warm table has not taken was first appended; zero at the store's head.
 *   A `Materialize.warmOnActivity` query reads zero before its first read and after `idle` stopped its projector
 *   (its other engines answer it at the head). When a read starts it again with events appended meanwhile, it reads
 *   the table's true lag, often `stale`, until the projector catches up, though its reads are answered at the head
 *   all along. A projector that ended on its own (an event its handlers cannot write) is not stopped: its query's
 *   lag grows until a read starts it again.
 *   The time is the event's first append, in whichever store that was: an event replicated by sync keeps its
 *   device's time, so a device reconnecting with a backlog of offline events makes the queries over their tags read
 *   as far behind as the oldest of them until their projectors take them.
 * - `requirement`: its policy's `freshness`, 5 seconds by default.
 * - `ratio`: `lag / requirement`.
 * - `health`: `ok` up to 1×, `late` above 1×, `stale` above 3×.
 *
 * @since 0.1.0
 * @public
 */
export interface QueryHealth {
	readonly query: string
	readonly lag: Duration.Duration
	readonly requirement: Duration.Duration
	readonly ratio: number
	readonly health: "ok" | "late" | "stale"
}

/**
 * The freshness of the warm queries a {@link layer} keeps, read from their checkpoints and the store's head. Provided
 * by {@link layer}; read it with {@link health}.
 *
 * @since 0.1.0
 * @public
 */
export class WarmHealth extends Context.Service<
	WarmHealth,
	{
		/** Each kept query's freshness, in the model's order; reading it also sets the query's gauges. */
		readonly health: Effect.Effect<ReadonlyArray<QueryHealth>, StorageFailure | ReadFailure>
	}
>()("causalog/WarmHealth") {}

/**
 * The freshness of each of `model`'s warm queries that the {@link layer} in context keeps: its lag, its requirement
 * (`Materialize.alwaysWarm({ freshness })`, `warmOnActivity({ freshness })`, 5 seconds by default), their ratio and a
 * health, `ok` up to 1×, `late` above 1× and `stale` above 3×. A `Materialize.lazy()` query, or one with no policy,
 * is not in the list: it is answered at the head.
 *
 * The layer sets the same reading, every second and at each call, as the gauges `causalog_query_lag_ratio` and
 * `causalog_query_health` (0 ok, 1 late, 2 stale), each tagged `query`.
 *
 * **Example** (Reporting the warm queries that fell behind)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Materialize, Model } from "causalog"
 * import { Warm } from "@causalog/projection-postgres"
 * import { Filter, library, Query } from "./library.js"
 *
 * const CatalogueSize = Query.make("CatalogueSize", {
 *   description: "How many books the catalogue holds.",
 *   params: {},
 *   sources: () => Filter.tag("BookAdded"),
 *   fold: (f) => f.count(),
 *   materialize: Materialize.alwaysWarm({ freshness: "2 seconds" }),
 * })
 * const Catalogue = Model.make("Catalogue", { events: library, commands: [], queries: [CatalogueSize] })
 *
 * // Under `Warm.layer(Catalogue, { schema })`: the queries past their requirement, and by how much.
 * export const behind = Warm.health(Catalogue).pipe(
 *   Effect.map((all) => all.filter((q) => q.health !== "ok").map((q) => `${q.query}: ${q.ratio.toFixed(1)}×`))
 * )
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const health = (model: Model.Model): Effect.Effect<ReadonlyArray<QueryHealth>, StorageFailure | ReadFailure, WarmHealth> =>
	Effect.gen(function* () {
		const all = yield* (yield* WarmHealth).health
		const names = new Set(model.queries.map((q) => q.name))
		return all.filter((h) => names.has(h.query))
	})
