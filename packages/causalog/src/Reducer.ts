/**
 * Reducers: the analysable folds (`docs/architecture/reducers.md`, "the note"). A query's fold may be a
 * reducer, or a record of them, from a closed set: `exists`, `count`, `sum`, `min`, `max`, `latest`, `first`,
 * `set`, each over one tag and reading a value through a selector (a typed string such as `"payload.reason"` or
 * `"backlinks.courier"`); `.exclude(revoker, via)` on any of them; `all({ … })` for a record; `groupBy(target, via,
 * inner)` as a whole fold. Each carries its description as data (its {@link ReducerSpec}), from which the answer
 * in memory, one SQL statement per store (`ReducerSql`), an incremental state for fold caches, a witness per
 * field and a printed pattern all follow.
 *
 *     fold: (f) => f.all({ assignments: f.count(), courier: f.latest("PackageAssigned", "backlinks.courier") })
 *
 * In memory each reducer is an `(empty, add, combine, answer)` triple over a state (§3.2): a join-semilattice
 * (`exists`, `min`, `max`, `latest`, `first`, `set`, and anything under `exclude`), or a commutative monoid
 * applied once per event id (`count`, `sum`). Its answer is a function of the set of source events, never of
 * their order. The triples are the reference every other engine is tested against.
 *
 * @module
 */
import { DateTime, Option } from "effect"

import type { Fold, FoldContext, Incremental } from "./Fold.js"
import type { EventIdBrand } from "./GraphNode.js"

// ============================================================================
// Events and context
// ============================================================================

/** The part of an event a reducer reads (a `StoredEvent` is one). */
export interface ReducerEvent {
	readonly tag: string
	readonly id: string
	readonly occurredAt: DateTime.Utc
	readonly payload: unknown
	readonly backlinks: object
}

const noContext: FoldContext = {}

// ============================================================================
// Specs and witnesses (§2.6, §3.4)
// ============================================================================

/** Who excludes a candidate: an event of `revoker` whose `backlinks[via]` is the candidate's id (§2.5). */
export interface Exclusion {
	readonly revoker: string
	readonly via: string
}

/** A reducer, as data: what the engines, the printer, the fingerprint and `Model.make` read (§2.6). */
export type ReducerSpec =
	| { readonly _tag: "Exists" | "Count"; readonly tag?: string; readonly exclude?: Exclusion }
	| {
			readonly _tag: "Sum" | "Min" | "Max" | "Latest" | "First" | "Set"
			readonly tag: string
			readonly select: string
			readonly exclude?: Exclusion
	  }
	| { readonly _tag: "All"; readonly fields: Readonly<Record<string, ReducerSpec>> }
	| {
			readonly _tag: "GroupBy"
			readonly target: string
			readonly via: Readonly<Record<string, string>>
			readonly inner: ReducerSpec
	  }

/** A `list` written as a record of selectors (DR-76): a row per event, in `(occurredAt, id)` order. */
export interface ListSpec {
	readonly _tag: "List"
	readonly fields: Readonly<Record<string, string>>
}

/** A fold whose logic is data: a reducer's spec, or a `list` of selectors. */
export type FoldSpec = ReducerSpec | ListSpec

/** Why an answer is what it is (§3.4): what `Queries.run(q, p, { explain: true })` gives beside the value. */
export type Witness =
	/** An empty `Option`, `false`, `0`, `[]`. */
	| { readonly _tag: "None" }
	/** `exists` (the first event), `min`, `max`, `latest`, `first`: the event chosen. */
	| { readonly _tag: "Event"; readonly id: string }
	/** `count`, `sum`: every contributor, in `(occurredAt, id)` order. */
	| { readonly _tag: "Events"; readonly ids: ReadonlyArray<string> }
	/** `set`: the first event per value, by value. */
	| { readonly _tag: "Elements"; readonly elements: ReadonlyArray<{ readonly value: unknown; readonly id: string }> }
	/** `exclude`: the inner witness over what was kept, and each excluded candidate with its first revoker. */
	| {
			readonly _tag: "Excluded"
			readonly kept: Witness
			readonly excluded: ReadonlyArray<{ readonly id: string; readonly by: string }>
	  }
	/** `all`: per field. */
	| { readonly _tag: "Fields"; readonly fields: Readonly<Record<string, Witness>> }
	/** `groupBy`: per key. */
	| { readonly _tag: "Groups"; readonly groups: Readonly<Record<string, Witness>> }
	/** `list`, `reduce`: everything folded, in `(occurredAt, id)` order. */
	| { readonly _tag: "Folded"; readonly ids: ReadonlyArray<string> }

/**
 * A selected value or a running total that is not a safe integer reached `sum` (§2.2): a defect, as the event's
 * schema let a non-integer through. Thrown by every engine alike, so it fails the run as a defect.
 */
export class ReducerValueNotInteger extends Error {
	readonly _tag = "ReducerValueNotInteger"
	constructor(
		readonly event: string,
		readonly value: unknown
	) {
		super(`sum: event ${event} gives ${String(value)}, which is not a safe integer (or the total no longer is)`)
	}
}

/**
 * A `groupBy` path could not be walked from an event: an ancestor on the way is unknown. `Queries.run` reads the
 * ancestors a path passes through before folding; a caller folding by hand passes them as the context's
 * `lookup`. A defect.
 */
export class ReducerKeyUnresolved extends Error {
	readonly _tag = "ReducerKeyUnresolved"
	constructor(
		readonly event: string,
		readonly path: string
	) {
		super(`groupBy: the key of event ${event} by path "${path}" cannot be resolved (an ancestor on the way is unknown)`)
	}
}

// ============================================================================
// The triple (§3.2)
// ============================================================================

/** A reducer's state, opaque outside its reducer. */
export interface State {
	readonly _State: unique symbol
}

/**
 * The in-memory form of a reducer (§3.2). `semilattice` says whether `combine` is idempotent (§3.1): when it is
 * not (`count`, `sum` and records holding them), `combine` is valid only on states of disjoint event sets.
 * `addMany` is `add` folded over `events` (in any order), done in one copy of the state.
 *
 * @internal
 */
export interface Triple<A> {
	readonly spec: ReducerSpec
	readonly semilattice: boolean
	readonly empty: State
	readonly add: (state: State, event: ReducerEvent, context: FoldContext) => State
	readonly addMany: (state: State, events: Iterable<ReducerEvent>, context: FoldContext) => State
	readonly combine: (a: State, b: State) => State
	readonly answer: (state: State) => A
	readonly witness: (state: State) => Witness
}

interface TypedTriple<A, S> {
	readonly spec: ReducerSpec
	readonly semilattice: boolean
	readonly empty: S
	readonly add: (state: S, event: ReducerEvent, context: FoldContext) => S
	readonly addMany?: (state: S, events: Iterable<ReducerEvent>, context: FoldContext) => S
	readonly combine: (a: S, b: S) => S
	readonly answer: (state: S) => A
	readonly witness: (state: S) => Witness
}

/** Every triple is written over its own state type and erased to {@link State} here. */
const erase = <A, S>(triple: TypedTriple<A, S>): Triple<A> =>
	({
		...triple,
		addMany:
			triple.addMany ??
			((state: S, events: Iterable<ReducerEvent>, context: FoldContext) => {
				let s = state
				for (const event of events) s = triple.add(s, event, context)
				return s
			}),
	}) as unknown as Triple<A>

/** `add` folded over `events` in the order given, from `empty`. @internal */
export const stateOf = <A>(triple: Triple<A>, events: Iterable<ReducerEvent>, context: FoldContext = noContext): State => {
	let state = triple.empty
	for (const event of events) state = triple.add(state, event, context)
	return state
}

/** The answer over batches: each folded to a state from `empty`, the states combined in the order given. @internal */
export const runBatched = <A>(
	triple: Triple<A>,
	batches: ReadonlyArray<ReadonlyArray<ReducerEvent>>,
	context: FoldContext = noContext
): A => triple.answer(batches.map((batch) => stateOf(triple, batch, context)).reduce(triple.combine, triple.empty))

// ============================================================================
// Orders (§3.3)
// ============================================================================

/** Strings by Unicode code point, not by UTF-16 code unit (`<`): §3.3. */
export const compareCodePoints = (a: string, b: string): number => {
	let i = 0
	let j = 0
	while (i < a.length && j < b.length) {
		const x = a.codePointAt(i) ?? 0
		const y = b.codePointAt(j) ?? 0
		if (x !== y) return x < y ? -1 : 1
		i += x > 0xffff ? 2 : 1
		j += y > 0xffff ? 2 : 1
	}
	return i < a.length ? 1 : j < b.length ? -1 : 0
}

const typeRank = (v: unknown): number =>
	typeof v === "boolean" ? 0 : typeof v === "number" ? 1 : typeof v === "string" ? 2 : DateTime.isDateTime(v) ? 3 : 4

/** Values of §3.3: numbers numerically, `DateTime` by epoch milliseconds, booleans `false < true`, strings by code point. */
export const compareValues = (a: unknown, b: unknown): number => {
	const ra = typeRank(a)
	const rb = typeRank(b)
	if (ra !== rb) return ra < rb ? -1 : 1
	if (typeof a === "number" && typeof b === "number") return a < b ? -1 : a > b ? 1 : 0
	if (typeof a === "string" && typeof b === "string") return compareCodePoints(a, b)
	if (typeof a === "boolean" && typeof b === "boolean") return a === b ? 0 : a ? 1 : -1
	if (DateTime.isDateTime(a) && DateTime.isDateTime(b)) {
		const d = DateTime.toEpochMillis(a) - DateTime.toEpochMillis(b)
		return d < 0 ? -1 : d > 0 ? 1 : 0
	}
	throw new TypeError(`Reducer: ${String(a)} and ${String(b)} have no order (§3.3)`)
}

/** `(occurredAt, id)`, the stamp `(occurredAt, id)` order is by. */
interface Stamp {
	readonly at: number
	readonly id: string
}

const stampOf = (event: ReducerEvent): Stamp => ({ at: DateTime.toEpochMillis(event.occurredAt), id: event.id })

const compareStamps = (a: Stamp, b: Stamp): number =>
	a.at !== b.at ? (a.at < b.at ? -1 : 1) : compareCodePoints(a.id, b.id)

// ============================================================================
// Selectors (§2.1)
// ============================================================================

/** The tags of an event union. */
export type TagOf<Ev> = Ev extends { readonly tag: infer T extends string } ? T : never

/** The events of one tag. */
export type OfTag<Ev, T> = Extract<Ev, { readonly tag: T }>

/** A selector over events of type `E` (§2.1): `"id"`, `"occurredAt"`, `"payload.<field>"` or `"backlinks.<key>"`. */
export type Selector<E> = E extends ReducerEvent
	? "id" | "occurredAt" | `payload.${keyof E["payload"] & string}` | `backlinks.${keyof E["backlinks"] & string}`
	: never

/** The value selector `S` reads from an event of type `E`, `undefined` included where it may be absent. */
export type SelectedValue<E, S> = E extends ReducerEvent
	? S extends "id"
		? E["id"]
		: S extends "occurredAt"
			? DateTime.Utc
			: S extends `payload.${infer F}`
				? F extends keyof E["payload"]
					? E["payload"][F]
					: undefined
				: S extends `backlinks.${infer K}`
					? K extends keyof E["backlinks"]
						? E["backlinks"][K]
						: undefined
					: never
	: never

/** The value selector `S` reads from an event of type `E`: never `null` or `undefined` (they do not contribute). */
export type Selected<E, S> = NonNullable<SelectedValue<E, S>>

/** The selectors of `E` whose value is a `V`. */
export type SelectorWhere<E, V> = { [S in Selector<E>]: Selected<E, S> extends V ? S : never }[Selector<E>]

/** The value `select` names on `event`, or `undefined` when it is absent or `null` (§2.1). @internal */
export const select = (event: ReducerEvent, selector: string): unknown => {
	let value: unknown
	if (selector === "id") value = event.id
	else if (selector === "occurredAt") value = event.occurredAt
	else if (selector.startsWith("payload.")) {
		const payload = event.payload
		value =
			typeof payload === "object" && payload !== null
				? (payload as Record<string, unknown>)[selector.slice(8)]
				: undefined
	} else if (selector.startsWith("backlinks.")) value = (event.backlinks as Record<string, unknown>)[selector.slice(10)]
	else throw new TypeError(`Reducer: unknown selector "${selector}"`)
	return value === null ? undefined : value
}

const SELECTOR = /^(id|occurredAt|(payload|backlinks)\.[A-Za-z_][A-Za-z0-9_]*)$/

const checkSelector = (selector: string): string => {
	if (!SELECTOR.test(selector))
		throw new TypeError(
			`Reducer: "${selector}" is not a selector ("id", "occurredAt", "payload.<field>" or "backlinks.<key>", top-level only)`
		)
	return selector
}

// ============================================================================
// The triples (§3.2)
// ============================================================================

const matches = (tag: string | undefined, event: ReducerEvent): boolean => tag === undefined || event.tag === tag

const lesser = (s: Stamp | undefined, t: Stamp): Stamp => (s === undefined || compareStamps(t, s) < 0 ? t : s)

/** `exists`: the least stamp seen, so its witness is the first event. */
const existsTriple = (tag: string | undefined) =>
	erase<boolean, Stamp | undefined>({
		spec: tag === undefined ? { _tag: "Exists" } : { _tag: "Exists", tag },
		semilattice: true,
		empty: undefined,
		add: (s, e) => (!matches(tag, e) ? s : lesser(s, stampOf(e))),
		combine: (a, b) => (b === undefined ? a : lesser(a, b)),
		answer: (s) => s !== undefined,
		witness: (s) => (s === undefined ? { _tag: "None" } : { _tag: "Event", id: s.id }),
	})

/** Contributors, as a tree: adding one or combining two is constant time; the witness flattens it. */
type Contributors = undefined | Stamp | { readonly left: Contributors; readonly right: Contributors }

const flatten = (tree: Contributors): Array<Stamp> => {
	const out: Array<Stamp> = []
	const stack: Array<Contributors> = [tree]
	while (stack.length > 0) {
		const node = stack.pop()
		if (node === undefined) continue
		if ("left" in node) stack.push(node.right, node.left)
		else out.push(node)
	}
	return out
}

/**
 * `count` and `sum`: a total and its contributors. The contributors are kept for the witness (§3.4: "every
 * contributor"); the total alone is the monoid of §3.1, so `combine` adds both and is valid on disjoint sets only.
 */
interface Total {
	readonly n: number
	readonly ids: Contributors
}

const checked = (n: number, event: string): number => {
	if (!Number.isSafeInteger(n)) throw new ReducerValueNotInteger(event, n)
	return n
}

const totalTriple = (spec: ReducerSpec, tag: string | undefined, valueOf: (e: ReducerEvent) => number | undefined) =>
	erase<number, Total>({
		spec,
		semilattice: false,
		empty: { n: 0, ids: undefined },
		add: (s, e) => {
			if (!matches(tag, e)) return s
			const v = valueOf(e)
			if (v === undefined) return s
			return { n: checked(s.n + v, e.id), ids: s.ids === undefined ? stampOf(e) : { left: s.ids, right: stampOf(e) } }
		},
		combine: (a, b) =>
			a.ids === undefined ? b : b.ids === undefined ? a : { n: checked(a.n + b.n, "(combined)"), ids: { left: a.ids, right: b.ids } },
		answer: (s) => s.n,
		witness: (s) =>
			s.ids === undefined ? { _tag: "None" } : { _tag: "Events", ids: flatten(s.ids).sort(compareStamps).map((t) => t.id) },
	})

const sumValue =
	(selector: string) =>
	(e: ReducerEvent): number | undefined => {
		const v = select(e, selector)
		if (v === undefined) return undefined
		if (typeof v !== "number" || !Number.isSafeInteger(v)) throw new ReducerValueNotInteger(e.id, v)
		return v
	}

/** One chosen event: its value and stamp. */
interface Chosen {
	readonly v: unknown
	readonly stamp: Stamp
}

/**
 * `min`, `max`, `latest`, `first`: the one event that wins by `better` (a total order on `(value, stamp)` or on
 * the stamp alone), so `combine` is idempotent.
 */
const chosenTriple = (
	spec: ReducerSpec & { readonly tag: string; readonly select: string },
	better: (a: Chosen, b: Chosen) => boolean
) =>
	erase<Option.Option<unknown>, Chosen | undefined>({
		spec,
		semilattice: true,
		empty: undefined,
		add: (s, e) => {
			if (e.tag !== spec.tag) return s
			const v = select(e, spec.select)
			if (v === undefined) return s
			const c = { v, stamp: stampOf(e) }
			return s === undefined || better(c, s) ? c : s
		},
		combine: (a, b) => (a === undefined ? b : b === undefined ? a : better(b, a) ? b : a),
		answer: (s) => (s === undefined ? Option.none() : Option.some(s.v)),
		witness: (s) => (s === undefined ? { _tag: "None" } : { _tag: "Event", id: s.stamp.id }),
	})

const byValueThenStamp = (a: Chosen, b: Chosen): number => compareValues(a.v, b.v) || compareStamps(a.stamp, b.stamp)

const encode = (v: unknown): string => {
	if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") return `${typeof v}:${String(v)}`
	throw new TypeError(`set: ${String(v)} is not a string, number or boolean (§2.1)`)
}

/** Keeps `c` for `key` in `m` (mutated) unless `m` has an earlier stamp for it. */
const keepLeastIn = (m: Map<string, Chosen>, key: string, c: Chosen): void => {
	const had = m.get(key)
	if (had === undefined || compareStamps(c.stamp, had.stamp) < 0) m.set(key, c)
}

/** `set`: per encoded value, the value and its least stamp. */
const setTriple = (tag: string, selector: string) => {
	const addInto = (m: Map<string, Chosen>, e: ReducerEvent): boolean => {
		if (e.tag !== tag) return false
		const v = select(e, selector)
		if (v === undefined) return false
		keepLeastIn(m, encode(v), { v, stamp: stampOf(e) })
		return true
	}
	return erase<ReadonlyArray<unknown>, ReadonlyMap<string, Chosen>>({
		spec: { _tag: "Set", tag, select: selector },
		semilattice: true,
		empty: new Map(),
		add: (s, e) => {
			if (e.tag !== tag || select(e, selector) === undefined) return s
			const next = new Map(s)
			addInto(next, e)
			return next
		},
		addMany: (s, events) => {
			let next: Map<string, Chosen> | undefined
			for (const e of events) {
				if (e.tag !== tag || select(e, selector) === undefined) continue
				next ??= new Map(s)
				addInto(next, e)
			}
			return next ?? s
		},
		combine: (a, b) => {
			if (b.size === 0) return a
			if (a.size === 0) return b
			const out = new Map(a)
			for (const [key, c] of b) keepLeastIn(out, key, c)
			return out
		},
		answer: (s) => [...s.values()].map((c) => c.v).sort(compareValues),
		witness: (s) =>
			s.size === 0
				? { _tag: "None" }
				: {
						_tag: "Elements",
						elements: [...s.values()]
							.sort((x, y) => compareValues(x.v, y.v))
							.map((c) => ({ value: c.v, id: c.stamp.id })),
					},
	})
}

/**
 * `r.exclude(R, K)`: two grow-only maps keyed by event id, so a semilattice whatever `r` is (§3.2). The answer
 * folds `r` over the candidates no revoker names (any order gives the same answer).
 */
interface ExclusionState {
	readonly cands: ReadonlyMap<string, ReducerEvent>
	/** Candidate id → its least revoker. */
	readonly revoked: ReadonlyMap<string, Stamp>
}

const excludeTriple = <A>(inner: Triple<A>, candidateTag: string, exclusion: Exclusion): Triple<A> => {
	const kept = (s: ExclusionState): State =>
		inner.addMany(
			inner.empty,
			[...s.cands.values()].filter((e) => !s.revoked.has(e.id)),
			noContext
		)
	const touches = (e: ReducerEvent) => e.tag === candidateTag || e.tag === exclusion.revoker
	const addInto = (cands: Map<string, ReducerEvent>, revoked: Map<string, Stamp>, e: ReducerEvent): void => {
		if (e.tag === candidateTag && !cands.has(e.id)) cands.set(e.id, e)
		if (e.tag === exclusion.revoker) {
			const target = (e.backlinks as Record<string, unknown>)[exclusion.via]
			if (typeof target === "string") {
				const had = revoked.get(target)
				const by = stampOf(e)
				if (had === undefined || compareStamps(by, had) < 0) revoked.set(target, by)
			}
		}
	}
	const many = (s: ExclusionState, events: Iterable<ReducerEvent>): ExclusionState => {
		let cands: Map<string, ReducerEvent> | undefined
		let revoked: Map<string, Stamp> | undefined
		for (const e of events) {
			if (!touches(e)) continue
			cands ??= new Map(s.cands)
			revoked ??= new Map(s.revoked)
			addInto(cands, revoked, e)
		}
		return cands === undefined || revoked === undefined ? s : { cands, revoked }
	}
	// `answer` has no context: candidates are folded with none, which every excludable reducer allows.
	return erase<A, ExclusionState>({
		spec: { ...(inner.spec as Extract<ReducerSpec, { readonly exclude?: Exclusion }>), exclude: exclusion },
		semilattice: true,
		empty: { cands: new Map(), revoked: new Map() },
		add: (s, e) => many(s, [e]),
		addMany: (s, events) => many(s, events),
		combine: (a, b) => {
			const cands = new Map(a.cands)
			for (const [id, e] of b.cands) cands.set(id, e)
			const revoked = new Map(a.revoked)
			for (const [id, by] of b.revoked) {
				const had = revoked.get(id)
				if (had === undefined || compareStamps(by, had) < 0) revoked.set(id, by)
			}
			return { cands, revoked }
		},
		answer: (s) => inner.answer(kept(s)),
		witness: (s) => ({
			_tag: "Excluded",
			kept: inner.witness(kept(s)),
			excluded: [...s.cands.values()]
				.flatMap((e) => {
					const by = s.revoked.get(e.id)
					return by === undefined ? [] : [{ stamp: stampOf(e), id: e.id, by: by.id }]
				})
				.sort((x, y) => compareStamps(x.stamp, y.stamp))
				.map(({ id, by }) => ({ id, by })),
		}),
	})
}

/** `all`: the product, fieldwise. */
const allTriple = (fields: Readonly<Record<string, Triple<unknown>>>) => {
	const names = Object.keys(fields)
	const each = <T>(f: (name: string, triple: Triple<unknown>) => T): Record<string, T> =>
		Object.fromEntries(names.map((k) => [k, f(k, fields[k]!)]))
	return erase<Readonly<Record<string, unknown>>, Readonly<Record<string, State>>>({
		spec: { _tag: "All", fields: each((_, t) => t.spec) },
		semilattice: names.every((k) => fields[k]!.semilattice),
		empty: each((_, t) => t.empty),
		add: (s, e, ctx) => each((k, t) => t.add(s[k]!, e, ctx)),
		addMany: (s, events, ctx) => {
			const list = Array.isArray(events) ? (events as ReadonlyArray<ReducerEvent>) : [...events]
			return each((k, t) => t.addMany(s[k]!, list, ctx))
		},
		combine: (a, b) => each((k, t) => t.combine(a[k]!, b[k]!)),
		answer: (s) => each((k, t) => t.answer(s[k]!)),
		witness: (s) => ({ _tag: "Fields", fields: each((k, t) => t.witness(s[k]!)) }),
	})
}

/**
 * The id at the end of `path` from `event`, walking `backlinks` through the context's `lookup`; `undefined` when a
 * step is absent (an optional backlink not set). @internal
 */
export const keyAlong = (event: ReducerEvent, path: string, context: FoldContext): string | undefined => {
	const steps = path.split(".")
	let at: ReducerEvent = event
	for (const [i, step] of steps.entries()) {
		const next = (at.backlinks as Record<string, unknown>)[step]
		if (typeof next !== "string") return undefined
		if (i === steps.length - 1) return next
		const parent = context.lookup?.(next)
		if (parent === undefined) throw new ReducerKeyUnresolved(event.id, path)
		at = parent
	}
	return undefined
}

/**
 * `groupBy`'s state: per key, the inner state, and one more inner state for the events of a tag with no path.
 * Those can only be revokers (`Model.make` refuses an inner reducer over a tag without a path, §2.2), and a
 * revoker's group is its candidate's, which only the candidate's id tells: so the unkeyed state is combined into
 * every group when it is read (§3.2).
 */
interface Groups {
	readonly groups: ReadonlyMap<string, State>
	readonly unkeyed: State
}

/** `groupBy`: a record keyed by id, keys in code-point order (§3.2). */
const groupByTriple = <A>(target: string, via: Readonly<Record<string, string>>, inner: Triple<A>) => {
	const read = (s: Groups, key: string): State => inner.combine(s.groups.get(key) ?? inner.empty, s.unkeyed)
	const many = (s: Groups, events: Iterable<ReducerEvent>, ctx: FoldContext): Groups => {
		const byKey = new Map<string, Array<ReducerEvent>>()
		const unkeyed: Array<ReducerEvent> = []
		for (const e of events) {
			const path = via[e.tag]
			if (path === undefined) {
				unkeyed.push(e)
				continue
			}
			const key = keyAlong(e, path, ctx)
			// An optional backlink absent on the way: the event belongs to no group, and is no revoker either.
			if (key === undefined) continue
			const list = byKey.get(key)
			if (list === undefined) byKey.set(key, [e])
			else list.push(e)
		}
		if (byKey.size === 0 && unkeyed.length === 0) return s
		const groups = byKey.size === 0 ? s.groups : new Map(s.groups)
		for (const [key, list] of byKey)
			(groups as Map<string, State>).set(key, inner.addMany(s.groups.get(key) ?? inner.empty, list, ctx))
		return { groups, unkeyed: unkeyed.length === 0 ? s.unkeyed : inner.addMany(s.unkeyed, unkeyed, ctx) }
	}
	return erase<Readonly<Record<string, A>>, Groups>({
		spec: { _tag: "GroupBy", target, via, inner: inner.spec },
		semilattice: inner.semilattice,
		empty: { groups: new Map(), unkeyed: inner.empty },
		add: (s, e, ctx) => many(s, [e], ctx),
		addMany: many,
		combine: (a, b) => {
			const groups = new Map(a.groups)
			for (const [key, state] of b.groups) {
				const had = groups.get(key)
				groups.set(key, had === undefined ? state : inner.combine(had, state))
			}
			return { groups, unkeyed: inner.combine(a.unkeyed, b.unkeyed) }
		},
		answer: (s) =>
			Object.fromEntries([...s.groups.keys()].sort(compareCodePoints).map((key) => [key, inner.answer(read(s, key))])),
		witness: (s) => ({
			_tag: "Groups",
			groups: Object.fromEntries(
				[...s.groups.keys()].sort(compareCodePoints).map((key) => [key, inner.witness(read(s, key))])
			),
		}),
	})
}

// ============================================================================
// Reducers as folds
// ============================================================================

/**
 * A reducer: a fold whose description is data. Usable as a query's whole fold or as a field of `all` (and of a
 * `groupBy`'s inner record).
 */
export interface Reducer<A, Ev = never> extends Fold<A, Ev> {
	readonly kind: "exists" | "count" | "reducer"
	readonly spec: ReducerSpec
	/** Marks a reducer apart from `groupBy`'s fold, which cannot sit in `all` (§2.2). */
	readonly _Reducer: true
}

/** A reducer over the events of tag `T`, which a revoker can exclude (§2.5). */
export interface Excludable<A, Ev, T extends string> extends Reducer<A, Ev> {
	/**
	 * This reducer over the events of `T` that no event of `revoker` (in the sources) backlinks through `via`. One
	 * revoker is enough; excluding is by identity, never by time.
	 */
	readonly exclude: <const R extends TagOf<Ev>, const K extends BacklinkKeysTo<Ev, R, T>>(
		revoker: R,
		via: K
	) => Reducer<A, Ev>
}

/** The backlink keys of `R`'s events that can name an event of tag `T`. */
export type BacklinkKeysTo<Ev, R, T extends string> =
	OfTag<Ev, R> extends { readonly backlinks: infer P }
		? { [K in keyof P & string]-?: [Extract<NonNullable<P[K]>, EventIdBrand<T>>] extends [never] ? never : K }[keyof P &
				string]
		: never

/** The answer of a fold or reducer. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- any event type
export type AnswerOfReducer<R> = R extends Fold<infer A, any> ? A : never

/** A `groupBy`'s inner answer: a reducer's, or a record's. */
export type AnswerOfInner<R> = R extends { readonly _Reducer: true }
	? AnswerOfReducer<R>
	: { readonly [K in keyof R]: AnswerOfReducer<R[K]> }

const triples = new WeakMap<object, Triple<unknown>>()

/** The in-memory triple of a fold whose description is a reducer spec, if it is one. @internal */
export const tripleOf = (
	fold: Fold<unknown, never>): Triple<unknown> | undefined => triples.get(fold)

const incrementalOf = <A>(triple: Triple<A>): Incremental<A, never> => ({
	empty: () => triple.empty,
	advance: (state, events, context) =>
		Option.some(triple.addMany(state as State, events as Iterable<ReducerEvent>, context ?? noContext)),
	answer: (state) => triple.answer(state as State),
})

/** A fold for `triple`, of `kind`, registered so `tripleOf` finds it. @internal */
const asFold = <A, Ev>(triple: Triple<A>, kind: Reducer<A, Ev>["kind"]): Reducer<A, Ev> => {
	const fold: Reducer<A, Ev> = {
		_tag: "Fold",
		kind,
		spec: triple.spec,
		_Reducer: true,
		run: (events, context) =>
			triple.answer(triple.addMany(triple.empty, events as unknown as Iterable<ReducerEvent>, context ?? noContext)),
		incremental: incrementalOf(triple) as Incremental<A, Ev>,
	}
	triples.set(fold, triple as Triple<unknown>)
	return fold
}

const excludable = <A, Ev, T extends string>(triple: Triple<A>, tag: string): Excludable<A, Ev, T> => {
	const fold = asFold<A, Ev>(triple, "reducer")
	const withExclude = Object.assign(fold, {
		exclude: (revoker: string, via: string) =>
			asFold<A, Ev>(excludeTriple(triple, tag, { revoker, via: checkKey(via) }), "reducer"),
	})
	return withExclude as unknown as Excludable<A, Ev, T>
}

const KEY = /^[A-Za-z_][A-Za-z0-9_]*$/

const checkKey = (key: string): string => {
	if (!KEY.test(key)) throw new TypeError(`Reducer: "${key}" is not a backlink key`)
	return key
}

/** The triple of a reducer given to `all` or `groupBy`; refuses a fold that is not one. */
const innerTriple = (fold: Fold<unknown, never>, where: string): Triple<unknown> => {
	const triple = tripleOf(fold)
	if (triple === undefined || (fold as Partial<Reducer<unknown>>)._Reducer !== true)
		throw new TypeError(`Reducer: ${where} takes reducers only (not ${fold.kind === "reducer" ? "groupBy" : fold.kind})`)
	return triple
}

// ============================================================================
// The kit (§2.2)
// ============================================================================

/** The tags one backlink definition points at: a tag, a union's members, or an optional backlink's target. */
type BacklinkTags<B> = B extends { readonly target: infer T }
	? T extends ReadonlyArray<infer M>
		? M
		: T
	: B extends ReadonlyArray<infer M>
		? M
		: B

/** The tags backlink `K` of any of `Tags` points at. */
type NextTags<Events, Tags, K extends string> = Tags extends keyof Events
	? Events[Tags] extends { readonly backlinks: infer L }
		? K extends keyof L
			? BacklinkTags<L[K]>
			: never
		: never
	: never

/**
 * Whether role path `P` from tags `Tags` ends at `Target`: the path is walked step by step (linear in its length),
 * rather than every path of the registry enumerated (`PathsTo`), to keep a reducer query's type cost shallow.
 */
type LeadsTo<Events, Tags, P extends string, Target extends string> = [Tags] extends [never]
	? false
	: P extends `${infer K}.${infer Rest}`
		? LeadsTo<Events, NextTags<Events, Tags, K>, Rest, Target>
		: Target extends NextTags<Events, Tags, P>
			? true
			: false

/** `via` as given, each path checked to lead to `Target` (a path that does not is a type error). */
type CheckedVia<Events, Via, Target extends string> = [keyof Events] extends [never]
	? Via
	: { readonly [T in keyof Via]: Via[T] extends string ? (LeadsTo<Events, T, Via[T], Target> extends true ? Via[T] : never) : Via[T] }

/** The reducers of the fold kit, typed by the sources' events `Ev` and the registry's events `Events`. */
export interface ReducerKit<Ev, Events = {}> {
	/** Whether any event (of `tag`) is folded. */
	readonly exists: {
		(): Reducer<boolean, Ev>
		<const T extends TagOf<Ev>>(tag: T): Excludable<boolean, Ev, T>
	}
	/** How many events (of `tag`) are folded. */
	readonly count: {
		(): Reducer<number, Ev>
		<const T extends TagOf<Ev>>(tag: T): Excludable<number, Ev, T>
	}
	/** The sum of the selected integers of `tag`'s events; `0` for none. */
	readonly sum: <const T extends TagOf<Ev>, const S extends SelectorWhere<OfTag<Ev, T>, number>>(
		tag: T,
		select: S
	) => Excludable<number, Ev, T>
	/** The least selected value of `tag`'s events (§3.3's order). */
	readonly min: <
		const T extends TagOf<Ev>,
		const S extends SelectorWhere<OfTag<Ev, T>, number | string | DateTime.Utc>,
	>(
		tag: T,
		select: S
	) => Excludable<Option.Option<Selected<OfTag<Ev, T>, S>>, Ev, T>
	/** The greatest selected value of `tag`'s events (§3.3's order). */
	readonly max: <
		const T extends TagOf<Ev>,
		const S extends SelectorWhere<OfTag<Ev, T>, number | string | DateTime.Utc>,
	>(
		tag: T,
		select: S
	) => Excludable<Option.Option<Selected<OfTag<Ev, T>, S>>, Ev, T>
	/** The selected value of `tag`'s event with the greatest `(occurredAt, id)`. */
	readonly latest: <const T extends TagOf<Ev>, const S extends Selector<OfTag<Ev, T>>>(
		tag: T,
		select: S
	) => Excludable<Option.Option<Selected<OfTag<Ev, T>, S>>, Ev, T>
	/** The selected value of `tag`'s event with the least `(occurredAt, id)`. */
	readonly first: <const T extends TagOf<Ev>, const S extends Selector<OfTag<Ev, T>>>(
		tag: T,
		select: S
	) => Excludable<Option.Option<Selected<OfTag<Ev, T>, S>>, Ev, T>
	/** The distinct selected values of `tag`'s events, sorted (§3.3). */
	readonly set: <const T extends TagOf<Ev>, const S extends SelectorWhere<OfTag<Ev, T>, string | number | boolean>>(
		tag: T,
		select: S
	) => Excludable<ReadonlyArray<Selected<OfTag<Ev, T>, S>>, Ev, T>
	/** A record of reducers folded over the same events. */
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- any answer
	readonly all: <const R extends Readonly<Record<string, Reducer<any, Ev>>>>(
		fields: R
	) => Reducer<{ readonly [K in keyof R]: AnswerOfReducer<R[K]> }, Ev>
	/**
	 * `inner` per id of `target`: each event of a tag in `via` belongs to the group of the `target` event its role
	 * path reaches. A whole fold: it cannot sit in `all` or in another `groupBy`.
	 */
	readonly groupBy: <
		const Target extends ([keyof Events] extends [never] ? string : keyof Events & string),
		const Via extends { readonly [T in TagOf<Ev>]?: string },
		// eslint-disable-next-line @typescript-eslint/no-explicit-any -- any answer
		const R extends Reducer<any, Ev> | Readonly<Record<string, Reducer<any, Ev>>>,
	>(
		target: Target,
		via: Via & CheckedVia<Events, Via, Target>,
		inner: R
	) => Fold<Readonly<Record<EventIdBrand<Target>, AnswerOfInner<R>>>, Ev>
}

/** The reducers, at any event type. @internal */
export const reducerKit = (): ReducerKit<never> => {
	const exists = (tag?: string) => {
		const triple = existsTriple(tag)
		return tag === undefined ? asFold(triple, "exists") : excludable(triple, tag)
	}
	const count = (tag?: string) => {
		const triple = totalTriple(tag === undefined ? { _tag: "Count" } : { _tag: "Count", tag }, tag, () => 1)
		return tag === undefined ? asFold(triple, "count") : excludable(triple, tag)
	}
	const chosen =
		(_tag: "Min" | "Max" | "Latest" | "First", better: (a: Chosen, b: Chosen) => boolean) =>
		(tag: string, selector: string) =>
			excludable(chosenTriple({ _tag, tag, select: checkSelector(selector) }, better), tag)
	const all = (fields: Readonly<Record<string, Fold<unknown, never>>>) =>
		allTriple(Object.fromEntries(Object.entries(fields).map(([k, f]) => [k, innerTriple(f, "all")])))
	return {
		exists: exists as never,
		count: count as never,
		sum: ((tag: string, selector: string) =>
			excludable(totalTriple({ _tag: "Sum", tag, select: checkSelector(selector) }, tag, sumValue(selector)), tag)) as never,
		min: chosen("Min", (a, b) => byValueThenStamp(a, b) < 0) as never,
		max: chosen("Max", (a, b) => byValueThenStamp(a, b) > 0) as never,
		latest: chosen("Latest", (a, b) => compareStamps(a.stamp, b.stamp) > 0) as never,
		first: chosen("First", (a, b) => compareStamps(a.stamp, b.stamp) < 0) as never,
		set: ((tag: string, selector: string) => excludable(setTriple(tag, checkSelector(selector)), tag)) as never,
		all: ((fields: Readonly<Record<string, Fold<unknown, never>>>) => asFold(all(fields), "reducer")) as never,
		groupBy: ((
			target: string,
			via: Readonly<Record<string, string>>,
			inner: Fold<unknown, never> | Readonly<Record<string, Fold<unknown, never>>>
		) => {
			for (const path of Object.values(via)) for (const step of path.split(".")) checkKey(step)
			const innerT =
				(inner as Partial<Fold<unknown>>)._tag === "Fold"
					? innerTriple(inner as Fold<unknown, never>, "groupBy")
					: all(inner as Readonly<Record<string, Fold<unknown, never>>>)
			const triple = groupByTriple(target, { ...via }, innerT)
			// Not a `Reducer`: it cannot sit in `all`.
			const fold = asFold(triple, "reducer")
			const { _Reducer: _, ...groupFold } = fold
			triples.set(groupFold, triple as Triple<unknown>)
			return groupFold
		}) as never,
	}
}

// ============================================================================
// `list` as a record of selectors (DR-76)
// ============================================================================

/** A row of `list({ … })`: each field's selected value (`undefined` where the event has none). */
export type ListRow<Ev, R> = { readonly [K in keyof R]: SelectedValue<Ev, R[K]> }

/** The row of `fields` for `event`. @internal */
export const listRow = (fields: Readonly<Record<string, string>>, event: ReducerEvent): Record<string, unknown> =>
	Object.fromEntries(Object.entries(fields).map(([k, selector]) => [k, select(event, selector)]))

/** `fields` checked as selectors. @internal */
export const listFields = (fields: Readonly<Record<string, string>>): Readonly<Record<string, string>> =>
	Object.fromEntries(Object.entries(fields).map(([k, s]) => [k, checkSelector(s)]))

// ============================================================================
// Witnesses of the other folds
// ============================================================================

/** The witness of a fold over `events` (any order), in context: its triple's, or every event folded. @internal */
export const witnessOf = (
	fold: Fold<unknown, never>, events: ReadonlyArray<ReducerEvent>, context: FoldContext = noContext): Witness => {
	const triple = tripleOf(fold)
	if (triple !== undefined) return triple.witness(triple.addMany(triple.empty, events, context))
	if (fold.kind === "exists" || fold.kind === "count")
		return events.length === 0 ? { _tag: "None" } : { _tag: "Folded", ids: events.map((e) => e.id) }
	return { _tag: "Folded", ids: events.map((e) => e.id) }
}

// ============================================================================
// What a spec reads
// ============================================================================

/** Every `groupBy` path in a spec, per tag. @internal */
export const groupPaths = (spec: FoldSpec | undefined): ReadonlyArray<{ readonly tag: string; readonly path: string }> => {
	if (spec === undefined) return []
	switch (spec._tag) {
		case "GroupBy":
			return [...Object.entries(spec.via).map(([tag, path]) => ({ tag, path })), ...groupPaths(spec.inner)]
		case "All":
			return Object.values(spec.fields).flatMap(groupPaths)
		default:
			return []
	}
}
