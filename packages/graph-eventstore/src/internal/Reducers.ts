/**
 * Reducers, in memory: the spike of QL02 (`docs/architecture/reducers.md`, the note). The kit of §2, the
 * `(empty, add, combine, answer)` triples of §3.2, the orders of values of §3.3 and the witnesses of §3.4, over
 * events of any shape that has a tag, an id, an `occurredAt`, a payload and parents.
 *
 * Internal and unexported: no entry point (`index.ts`, `store.ts`, `memory.ts`, `internal/index.ts`) reaches
 * this module. QL03a promotes it into `Fold.ts` and `Query.ts`, typed against the registry (`BacklinkKeysTo`,
 * `PathsTo`), with the SQL of §4. It imports only `effect`, so a test elsewhere in the repository may import it
 * by path (`examples/company/test/reducers.test.ts`).
 *
 * The engines of the note are not here: a caller folds `add` over events in any order, or folds batches to
 * states and `combine`s them. `groupBy` reads each event's key by walking `parents` through `ctx.lookup`, the
 * fallback the note's §2.4 names for events without `backlink_paths` (open point O11).
 *
 * @internal
 */
import { DateTime, Option } from "effect"

// ============================================================================
// Events and context
// ============================================================================

/** The part of an event a reducer reads (a `StoredEvent` is one). */
export interface ReducerEvent {
	readonly tag: string
	readonly id: string
	readonly occurredAt: DateTime.Utc
	readonly payload: unknown
	readonly parents: object
}

/** What `add` may read beyond the event: the events `groupBy`'s paths walk through. */
export interface ReducerContext {
	/** An event by id (an ancestor of a folded event), or `undefined` when it is not known. */
	readonly lookup?: (id: string) => ReducerEvent | undefined
}

/** The context with no lookup: enough for everything but `groupBy`. */
export const noContext: ReducerContext = {}

// ============================================================================
// Specs and witnesses (§2.6, §3.4)
// ============================================================================

/** Who excludes a candidate: an event of `revoker` whose `parents[via]` is the candidate's id. */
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

/** Why an answer is what it is (§3.4). */
export type Witness =
	| { readonly _tag: "None" }
	| { readonly _tag: "Event"; readonly id: string }
	| { readonly _tag: "Events"; readonly ids: ReadonlyArray<string> }
	| { readonly _tag: "Elements"; readonly elements: ReadonlyArray<{ readonly value: unknown; readonly id: string }> }
	| {
			readonly _tag: "Excluded"
			readonly kept: Witness
			readonly excluded: ReadonlyArray<{ readonly id: string; readonly by: string }>
	  }
	| { readonly _tag: "Fields"; readonly fields: Readonly<Record<string, Witness>> }
	| { readonly _tag: "Groups"; readonly groups: Readonly<Record<string, Witness>> }

/** A selected value or a running total that is not a safe integer reached `sum` (§2.2): a defect. */
export class ReducerValueNotInteger extends Error {
	readonly _tag = "ReducerValueNotInteger"
	constructor(
		readonly event: string,
		readonly value: unknown
	) {
		super(`sum: event ${event} gives ${String(value)}, which is not a safe integer (or the total no longer is)`)
	}
}

/** A `groupBy` path could not be walked: `ctx.lookup` is missing or does not know an ancestor. */
export class ReducerKeyUnresolved extends Error {
	readonly _tag = "ReducerKeyUnresolved"
	constructor(
		readonly event: string,
		readonly path: string
	) {
		super(`groupBy: the key of event ${event} by path "${path}" cannot be resolved (no lookup, or an unknown ancestor)`)
	}
}

// ============================================================================
// The triple
// ============================================================================

/**
 * The in-memory form of a reducer (§3.2). `S` is hidden: a reducer's state is only ever passed back to the same
 * reducer. `semilattice` says whether `combine` is idempotent (§3.1): when it is not (`count`, `sum` and records
 * holding them), `combine` is valid only on states of disjoint event sets.
 */
export interface Triple<A> {
	readonly spec: ReducerSpec
	readonly semilattice: boolean
	readonly empty: State
	readonly add: (state: State, event: ReducerEvent, ctx: ReducerContext) => State
	readonly combine: (a: State, b: State) => State
	readonly answer: (state: State) => A
	readonly witness: (state: State) => Witness
}

/** A reducer's state, opaque outside its reducer. */
export interface State {
	readonly _State: unique symbol
}

/** A reducer that can sit in `all` (every reducer but `groupBy`). */
export interface Reducer<A> extends Triple<A> {
	readonly _tag: "Reducer"
}

/** A reducer over one tag's events, which a revoker can exclude (§2.5). */
export interface Excludable<A, Ev extends ReducerEvent> extends Reducer<A> {
	readonly exclude: <const R extends TagOf<Ev>>(revoker: R, via: BacklinkKeyOf<OfTag<Ev, R>>) => Reducer<A>
}

/** `groupBy`'s reducer: a whole fold, not usable inside `all` or another `groupBy` (§2.2). */
export interface GroupBy<A> extends Triple<A> {
	readonly _tag: "GroupBy"
}

/** The answer of a reducer. */
export type AnswerOfReducer<R> = R extends Triple<infer A> ? A : never

// Internal: every triple is written over its own state type and erased to `State` here.
const erase = <A, S>(triple: {
	readonly spec: ReducerSpec
	readonly semilattice: boolean
	readonly empty: S
	readonly add: (state: S, event: ReducerEvent, ctx: ReducerContext) => S
	readonly combine: (a: S, b: S) => S
	readonly answer: (state: S) => A
	readonly witness: (state: S) => Witness
}): Reducer<A> => ({ _tag: "Reducer", ...(triple as unknown as Triple<A>) })

// ============================================================================
// Engines: what a caller does with a triple
// ============================================================================

/** `add` folded over `events` in the order given, from `empty`. */
export const stateOf = <A>(
	reducer: Triple<A>,
	events: Iterable<ReducerEvent>,
	ctx: ReducerContext = noContext
): State => {
	let state = reducer.empty
	for (const event of events) state = reducer.add(state, event, ctx)
	return state
}

/** The answer over `events`, folded in the order given (any order gives the same answer: §3.1). */
export const run = <A>(reducer: Triple<A>, events: Iterable<ReducerEvent>, ctx: ReducerContext = noContext): A =>
	reducer.answer(stateOf(reducer, events, ctx))

/** The answer over batches: each folded to a state from `empty`, the states combined in the order given. */
export const runBatched = <A>(
	reducer: Triple<A>,
	batches: ReadonlyArray<ReadonlyArray<ReducerEvent>>,
	ctx: ReducerContext = noContext
): A => reducer.answer(batches.map((batch) => stateOf(reducer, batch, ctx)).reduce(reducer.combine, reducer.empty))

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
	throw new TypeError(`Reducers: ${String(a)} and ${String(b)} have no order (§3.3)`)
}

/** `(occurredAt, id)`, the stamp `byOccurredAtThenId` orders by. */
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

/** The backlink keys of an event type. */
export type BacklinkKeyOf<E> = E extends { readonly parents: infer P } ? keyof P & string : never

/** A selector over events of type `E` (§2.1). */
export type Selector<E> = E extends ReducerEvent
	? "id" | "occurredAt" | `payload.${keyof E["payload"] & string}` | `parents.${keyof E["parents"] & string}`
	: never

/** The value selector `S` reads from an event of type `E`: never `null` or `undefined` (they do not contribute). */
export type Selected<E, S> = NonNullable<
	E extends ReducerEvent
		? S extends "id"
			? E["id"]
			: S extends "occurredAt"
				? DateTime.Utc
				: S extends `payload.${infer F}`
					? F extends keyof E["payload"]
						? E["payload"][F]
						: never
					: S extends `parents.${infer K}`
						? K extends keyof E["parents"]
							? E["parents"][K]
							: never
						: never
		: never
>

/** The selectors of `E` whose value is a `V`. */
export type SelectorWhere<E, V> = { [S in Selector<E>]: Selected<E, S> extends V ? S : never }[Selector<E>]

/** The value `select` names on `event`, or `undefined` when it is absent or `null` (§2.1). */
export const select = (event: ReducerEvent, selector: string): unknown => {
	let value: unknown
	if (selector === "id") value = event.id
	else if (selector === "occurredAt") value = event.occurredAt
	else if (selector.startsWith("payload.")) {
		const payload = event.payload
		value = typeof payload === "object" && payload !== null ? (payload as Record<string, unknown>)[selector.slice(8)] : undefined
	} else if (selector.startsWith("parents.")) value = (event.parents as Record<string, unknown>)[selector.slice(8)]
	else throw new TypeError(`Reducers: unknown selector "${selector}"`)
	return value === null ? undefined : value
}

// ============================================================================
// The reducers (§2.2, §3.2)
// ============================================================================

const matches = (tag: string | undefined, event: ReducerEvent): boolean => tag === undefined || event.tag === tag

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

const lesser = (s: Stamp | undefined, t: Stamp): Stamp => (s === undefined || compareStamps(t, s) < 0 ? t : s)

/**
 * `count` and `sum`: a total and its contributors. The contributors are kept for the witness (§3.4: "every
 * contributor"); the total alone is the monoid of §3.1, so `combine` adds both and is valid on disjoint sets only.
 */
interface Total {
	readonly n: number
	readonly ids: ReadonlyArray<Stamp>
}

const totalTriple = (spec: ReducerSpec, tag: string | undefined, valueOf: (e: ReducerEvent) => number | undefined) =>
	erase<number, Total>({
		spec,
		semilattice: false,
		empty: { n: 0, ids: [] },
		add: (s, e) => {
			if (!matches(tag, e)) return s
			const v = valueOf(e)
			if (v === undefined) return s
			return { n: checked(s.n + v, e.id), ids: [...s.ids, stampOf(e)] }
		},
		combine: (a, b) => ({ n: checked(a.n + b.n, "(combined)"), ids: [...a.ids, ...b.ids] }),
		answer: (s) => s.n,
		witness: (s) =>
			s.ids.length === 0 ? { _tag: "None" } : { _tag: "Events", ids: [...s.ids].sort(compareStamps).map((t) => t.id) },
	})

const checked = (n: number, event: string): number => {
	if (!Number.isSafeInteger(n)) throw new ReducerValueNotInteger(event, n)
	return n
}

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
const chosenTriple = (spec: ReducerSpec & { readonly tag: string; readonly select: string }, better: (a: Chosen, b: Chosen) => boolean) =>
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

/** `set`: per encoded value, the value and its least stamp. */
const setTriple = (tag: string, selector: string) =>
	erase<ReadonlyArray<unknown>, ReadonlyMap<string, Chosen>>({
		spec: { _tag: "Set", tag, select: selector },
		semilattice: true,
		empty: new Map(),
		add: (s, e) => {
			if (e.tag !== tag) return s
			const v = select(e, selector)
			if (v === undefined) return s
			return keepLeast(s, encode(v), { v, stamp: stampOf(e) })
		},
		combine: (a, b) => {
			let out = a
			for (const [key, c] of b) out = keepLeast(out, key, c)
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

const encode = (v: unknown): string => {
	if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") return `${typeof v}:${String(v)}`
	throw new TypeError(`set: ${String(v)} is not a string, number or boolean (§2.1)`)
}

const keepLeast = (s: ReadonlyMap<string, Chosen>, key: string, c: Chosen): ReadonlyMap<string, Chosen> => {
	const had = s.get(key)
	if (had !== undefined && compareStamps(had.stamp, c.stamp) <= 0) return s
	const next = new Map(s)
	next.set(key, c)
	return next
}

/**
 * `r.exclude(R, K)`: two grow-only maps keyed by event id, so a semilattice whatever `r` is (§3.2). The answer
 * folds `r` over the candidates no revoker names, in stamp order (any order gives the same answer).
 */
interface ExclusionState {
	readonly cands: ReadonlyMap<string, ReducerEvent>
	/** Candidate id → its least revoker. */
	readonly revoked: ReadonlyMap<string, Stamp>
}

const excludeTriple = <A>(inner: Reducer<A>, candidateTag: string, exclusion: Exclusion): Reducer<A> => {
	const kept = (s: ExclusionState, ctx: ReducerContext): State =>
		stateOf(
			inner,
			[...s.cands.values()].filter((e) => !s.revoked.has(e.id)),
			ctx
		)
	// `answer` has no context; candidates are folded with none, which every excludable reducer allows.
	return erase<A, ExclusionState>({
		spec: { ...(inner.spec as Extract<ReducerSpec, { readonly exclude?: Exclusion }>), exclude: exclusion },
		semilattice: true,
		empty: { cands: new Map(), revoked: new Map() },
		add: (s, e) => {
			let next = s
			if (e.tag === candidateTag && !s.cands.has(e.id)) {
				const cands = new Map(s.cands)
				cands.set(e.id, e)
				next = { ...next, cands }
			}
			if (e.tag === exclusion.revoker) {
				const target = (e.parents as Record<string, unknown>)[exclusion.via]
				if (typeof target === "string") {
					const had = next.revoked.get(target)
					const by = stampOf(e)
					if (had === undefined || compareStamps(by, had) < 0) {
						const revoked = new Map(next.revoked)
						revoked.set(target, by)
						next = { ...next, revoked }
					}
				}
			}
			return next
		},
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
		answer: (s) => inner.answer(kept(s, noContext)),
		witness: (s) => ({
			_tag: "Excluded",
			kept: inner.witness(kept(s, noContext)),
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

const excludable = <A, Ev extends ReducerEvent>(reducer: Reducer<A>, tag: string): Excludable<A, Ev> => ({
	...reducer,
	exclude: (revoker, via) => excludeTriple(reducer, tag, { revoker, via }),
})

/** `all`: the product, fieldwise. */
const allTriple = <R extends Readonly<Record<string, Reducer<unknown>>>>(fields: R) => {
	const names = Object.keys(fields)
	return erase<{ readonly [K in keyof R]: AnswerOfReducer<R[K]> }, Readonly<Record<string, State>>>({
		spec: { _tag: "All", fields: Object.fromEntries(names.map((k) => [k, fields[k].spec])) },
		semilattice: names.every((k) => fields[k].semilattice),
		empty: Object.fromEntries(names.map((k) => [k, fields[k].empty])),
		add: (s, e, ctx) => Object.fromEntries(names.map((k) => [k, fields[k].add(s[k], e, ctx)])),
		combine: (a, b) => Object.fromEntries(names.map((k) => [k, fields[k].combine(a[k], b[k])])),
		answer: (s) =>
			Object.fromEntries(names.map((k) => [k, fields[k].answer(s[k])])) as {
				readonly [K in keyof R]: AnswerOfReducer<R[K]>
			},
		witness: (s) => ({ _tag: "Fields", fields: Object.fromEntries(names.map((k) => [k, fields[k].witness(s[k])])) }),
	})
}

/** The id at the end of `path` from `event`, walking `parents` through `ctx.lookup`; `undefined` when a step is absent. */
export const keyAlong = (event: ReducerEvent, path: string, ctx: ReducerContext): string | undefined => {
	const steps = path.split(".")
	let at: ReducerEvent = event
	for (const [i, step] of steps.entries()) {
		const next = (at.parents as Record<string, unknown>)[step]
		if (typeof next !== "string") return undefined
		if (i === steps.length - 1) return next
		const parent = ctx.lookup?.(next)
		if (parent === undefined) throw new ReducerKeyUnresolved(event.id, path)
		at = parent
	}
	return undefined
}

/**
 * `groupBy`'s state: per key, the inner state, and one more inner state for the events of a tag with no path.
 * Those can only be revokers (`Model.make` refuses an inner reducer over a tag without a path, §2.2), and a
 * revoker's group is its candidate's, which only the candidate's id tells: so the unkeyed state is combined into
 * every group when it is read. Changed by QL02: the note's "no key: unchanged" lost revokers with no path.
 */
interface Groups {
	readonly groups: ReadonlyMap<string, State>
	readonly unkeyed: State
}

/** `groupBy`: a record keyed by id, keys in code-point order (§3.2). */
const groupByTriple = <A>(target: string, via: Readonly<Record<string, string>>, inner: Reducer<A>) => {
	const read = (s: Groups, key: string): State => inner.combine(s.groups.get(key) ?? inner.empty, s.unkeyed)
	return {
		...erase<Readonly<Record<string, A>>, Groups>({
			spec: { _tag: "GroupBy", target, via, inner: inner.spec },
			semilattice: inner.semilattice,
			empty: { groups: new Map(), unkeyed: inner.empty },
			add: (s, e, ctx) => {
				const path = via[e.tag]
				if (path === undefined) return { ...s, unkeyed: inner.add(s.unkeyed, e, ctx) }
				const key = keyAlong(e, path, ctx)
				// An optional backlink absent on the way: the event belongs to no group, and is no revoker either.
				if (key === undefined) return s
				const groups = new Map(s.groups)
				groups.set(key, inner.add(s.groups.get(key) ?? inner.empty, e, ctx))
				return { ...s, groups }
			},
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
		}),
		_tag: "GroupBy",
	} as GroupBy<Readonly<Record<string, A>>>
}

// ============================================================================
// The kit (§2.2)
// ============================================================================

/** The reducer kit over events of type `Ev` (the sources' events, in QL03a). */
export interface ReducerKit<Ev extends ReducerEvent> {
	readonly exists: {
		(): Reducer<boolean>
		<const T extends TagOf<Ev>>(tag: T): Excludable<boolean, Ev>
	}
	readonly count: {
		(): Reducer<number>
		<const T extends TagOf<Ev>>(tag: T): Excludable<number, Ev>
	}
	readonly sum: <const T extends TagOf<Ev>, const S extends SelectorWhere<OfTag<Ev, T>, number>>(
		tag: T,
		select: S
	) => Excludable<number, Ev>
	readonly min: <
		const T extends TagOf<Ev>,
		const S extends SelectorWhere<OfTag<Ev, T>, number | string | DateTime.Utc>,
	>(
		tag: T,
		select: S
	) => Excludable<Option.Option<Selected<OfTag<Ev, T>, S>>, Ev>
	readonly max: ReducerKit<Ev>["min"]
	readonly latest: <const T extends TagOf<Ev>, const S extends Selector<OfTag<Ev, T>>>(
		tag: T,
		select: S
	) => Excludable<Option.Option<Selected<OfTag<Ev, T>, S>>, Ev>
	readonly first: ReducerKit<Ev>["latest"]
	readonly set: <const T extends TagOf<Ev>, const S extends SelectorWhere<OfTag<Ev, T>, string | number | boolean>>(
		tag: T,
		select: S
	) => Excludable<ReadonlyArray<Selected<OfTag<Ev, T>, S>>, Ev>
	readonly all: <const R extends Readonly<Record<string, Reducer<unknown>>>>(
		fields: R
	) => Reducer<{ readonly [K in keyof R]: AnswerOfReducer<R[K]> }>
	readonly groupBy: <const R extends Reducer<unknown>>(
		target: string,
		via: { readonly [T in TagOf<Ev>]?: string },
		inner: R
	) => GroupBy<Readonly<Record<string, AnswerOfReducer<R>>>>
}

/** The kit, at any event type. */
export const reducerKit = <Ev extends ReducerEvent>(): ReducerKit<Ev> => {
	const exists = (tag?: string) => {
		const r = existsTriple(tag)
		return tag === undefined ? r : excludable(r, tag)
	}
	const count = (tag?: string) => {
		const r = totalTriple(tag === undefined ? { _tag: "Count" } : { _tag: "Count", tag }, tag, () => 1)
		return tag === undefined ? r : excludable(r, tag)
	}
	const chosen = (_tag: "Min" | "Max" | "Latest" | "First", better: (a: Chosen, b: Chosen) => boolean) => (tag: string, selector: string) =>
		excludable(chosenTriple({ _tag, tag, select: selector }, better), tag)
	return {
		exists: exists as ReducerKit<Ev>["exists"],
		count: count as ReducerKit<Ev>["count"],
		sum: ((tag: string, selector: string) =>
			excludable(totalTriple({ _tag: "Sum", tag, select: selector }, tag, sumValue(selector)), tag)) as never,
		min: chosen("Min", (a, b) => byValueThenStamp(a, b) < 0) as never,
		max: chosen("Max", (a, b) => byValueThenStamp(a, b) > 0) as never,
		latest: chosen("Latest", (a, b) => compareStamps(a.stamp, b.stamp) > 0) as never,
		first: chosen("First", (a, b) => compareStamps(a.stamp, b.stamp) < 0) as never,
		set: ((tag: string, selector: string) => excludable(setTriple(tag, selector), tag)) as never,
		all: ((fields: Readonly<Record<string, Reducer<unknown>>>) => allTriple(fields)) as never,
		groupBy: ((target: string, via: Readonly<Record<string, string>>, inner: Reducer<unknown>) =>
			groupByTriple(target, via, inner)) as never,
	}
}
