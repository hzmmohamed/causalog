// Reducers as a fold-kit extension (QL04): the minimal typed shape of the reducer algebra of
// docs/architecture/query-language.md §3.2, over the library's real `FoldKit`, `Fold` and `Query.make` types, so the
// `reducers` command style (gen.mjs) measures what a real implementation's types would cost. Not the library's:
// the runtime halves are the plainest folds that give the typed answer (no SQL, no witnesses, no intents).
//
//   const Q = reducerQueries(registry)
//   Q.make("DeviceHolders", {
//     description: "…", params: {}, sources: () => Filter.tag("DeviceIssued", "DeviceReturned"),
//     fold: (f) => f.groupBy(f.path("DeviceIssued", "device"), {
//       holder: f.latest("DeviceIssued", (e) => e.parents.holder).exclude("DeviceReturned", "issue"),
//       issues: f.count("DeviceIssued"),
//     }),
//   })
//
// What it approximates: `exists`, `count`, `latest`, `set`, `groupBy` over a declared one-hop path, a record (the
// product), and `.exclude(revoker, backlink)`, each typed by the sources' events as the fold kit is; `sum`, `min`,
// `max`, `first` and multi-hop paths are the same shapes and are left out. A real implementation adds a kind and an
// analysable description to each reducer (for SQL and intents); those are values, not types, and cost nothing here.
/* eslint-disable @typescript-eslint/no-explicit-any */
import { Option } from "effect"

import { foldKit } from "../../src/Fold.js"
import { queryKit } from "../../src/Query.js"

import type { SealedEventRegistry } from "../../src/EventRegistry.js"
import type { Fold, FoldKit } from "../../src/Fold.js"
import type { EventIdBrand } from "../../src/GraphNode.js"
import type { FilterExpr } from "../../src/LineageEventFilter.js"
import type { ParamsDefinition, ParamsType, Query, QueryBound, SourceEvent } from "../../src/Query.js"

type Ev0 = { readonly tag: string; readonly id: string; readonly parents: object }
type TagOf<Ev> = Ev extends { readonly tag: infer T extends string } ? T : never
type OfTag<Ev, T> = Extract<Ev, { readonly tag: T }>
type ParentsOf<Ev, T> = OfTag<Ev, T> extends { readonly parents: infer P } ? P : never
/** The backlink keys of tag `T`'s events whose parent is an id of tag `Target`. */
type KeysTo<Ev, T, Target extends string> = {
	[K in keyof ParentsOf<Ev, T> & string]-?: [Extract<ParentsOf<Ev, T>[K], EventIdBrand<Target>>] extends [never] ? never : K
}[keyof ParentsOf<Ev, T> & string]

/** A reducer: a fold (so it can be a query's whole fold) that records which reducer it is. */
export interface Reducer<A, Ev> extends Fold<A, Ev> {
	readonly reducer: "exists" | "count" | "latest" | "set" | "groupBy" | "record"
}
/** A reducer over one tag's events that a revoker can drop (an anti-join along a backlink, C5). */
export interface Excludable<A, Ev, T extends string> extends Reducer<A, Ev> {
	readonly exclude: <const R extends TagOf<Ev>, const K extends KeysTo<Ev, R, T>>(revoker: R, via: K) => Reducer<A, Ev>
}
/** A declared one-hop path from tag `T` by backlink `K`: what `groupBy` keys by. */
export interface Path<Ev, T extends string, K extends string> {
	readonly tag: T
	readonly key: K
	readonly _id?: (event: OfTag<Ev, T>) => NonNullable<ParentsOf<Ev, T>[K & keyof ParentsOf<Ev, T>]>
}
type AnswerOfReducer<R> = R extends Reducer<infer A, any> ? A : never
type RecordAnswer<Rs> = { readonly [F in keyof Rs]: AnswerOfReducer<Rs[F]> }

/** The fold kit with reducers, typed by the sources' events `Ev`. */
export interface ReducerKit<Ev> extends Omit<FoldKit<Ev>, "exists" | "count"> {
	readonly exists: <const T extends TagOf<Ev> = TagOf<Ev>>(tag?: T) => Reducer<boolean, Ev>
	readonly count: <const T extends TagOf<Ev> = TagOf<Ev>>(tag?: T) => Reducer<number, Ev>
	readonly latest: <const T extends TagOf<Ev>, A>(tag: T, f: (event: OfTag<Ev, T>) => A) => Excludable<Option.Option<A>, Ev, T>
	readonly set: <const T extends TagOf<Ev>, A>(tag: T, f: (event: OfTag<Ev, T>) => A) => Excludable<ReadonlySet<A>, Ev, T>
	readonly path: <const T extends TagOf<Ev>, const K extends keyof ParentsOf<Ev, T> & string>(tag: T, key: K) => Path<Ev, T, K>
	readonly groupBy: <T extends string, K extends string, const Rs extends Record<string, Reducer<any, Ev>>>(
		path: Path<Ev, T, K>,
		record: Rs
	) => Reducer<ReadonlyMap<NonNullable<ParentsOf<Ev, T>[K & keyof ParentsOf<Ev, T>]>, RecordAnswer<Rs>>, Ev>
	readonly record: <const Rs extends Record<string, Reducer<any, Ev>>>(record: Rs) => Reducer<RecordAnswer<Rs>, Ev>
}

// ---- runtime: the plainest folds with these answers ------------------------------------------------------
const reducer = <A>(kind: Reducer<A, any>["reducer"], run: (events: ReadonlyArray<Ev0>) => A): Reducer<A, any> => ({
	_tag: "Fold",
	kind: "reduce",
	reducer: kind,
	run: run as never,
})
const ofTag = (events: ReadonlyArray<Ev0>, tag?: string) => (tag === undefined ? events : events.filter((e) => e.tag === tag))
const excludable = <A>(kind: Reducer<A, any>["reducer"], tag: string, run: (events: ReadonlyArray<Ev0>) => A): Excludable<A, any, string> => ({
	...reducer(kind, run),
	exclude: (revoker: string, via: string) =>
		reducer(kind, (events) => {
			const revoked = new Set(ofTag(events, revoker).map((e) => (e.parents as Record<string, string>)[via]))
			return run(events.filter((e) => e.tag !== tag || !revoked.has(e.id)))
		}),
})
const reducerKit: ReducerKit<any> = {
	...foldKit<any>(),
	exists: (tag) => reducer("exists", (events) => ofTag(events, tag).length > 0),
	count: (tag) => reducer("count", (events) => ofTag(events, tag).length),
	latest: (tag, f) => excludable("latest", tag, (events) => Option.map(Option.fromNullishOr(ofTag(events, tag).at(-1)), f)),
	set: (tag, f) => excludable("set", tag, (events) => new Set(ofTag(events, tag).map(f))),
	path: (tag, key) => ({ tag, key }),
	groupBy: (path, record) =>
		reducer("groupBy", (events) => {
			const groups = new Map<string, Array<Ev0>>()
			for (const e of events) {
				const key = e.tag === path.tag ? (e.parents as Record<string, string>)[path.key] : undefined
				if (key !== undefined) groups.set(key, [...(groups.get(key) ?? []), e])
			}
			return new Map([...groups].map(([k, es]) => [k, Object.fromEntries(Object.entries(record).map(([n, r]) => [n, r.run(es)]))])) as never
		}),
	record: (record) => reducer("record", (events) => Object.fromEntries(Object.entries(record).map(([n, r]) => [n, r.run(events)])) as never),
}

type Tags<Reg extends SealedEventRegistry> = keyof Reg["events"] & string

/** `Query.make` whose fold takes the kit with reducers: the library's `make`, the same generics. */
export interface ReducerQueries<Reg extends SealedEventRegistry> {
	readonly make: <const Name extends string, P extends ParamsDefinition, F extends FilterExpr<Reg, Tags<Reg>>, A>(
		name: Name,
		definition: {
			readonly description: string
			readonly params: P
			readonly sources: (params: ParamsType<P>) => F
			readonly fold: (f: ReducerKit<SourceEvent<Reg, F>>) => Fold<A, SourceEvent<Reg, F>>
			readonly bound?: QueryBound
		}
	) => Query<Name, ParamsType<P>, A, Reg>
}

/** The reducer queries of `registry`: the library's query kit, its fold kit extended with reducers. */
export const reducerQueries = <Reg extends SealedEventRegistry>(registry: Reg): ReducerQueries<Reg> => {
	const { Query } = queryKit(registry)
	return {
		make: (name, definition) => Query.make(name, { ...definition, fold: () => definition.fold(reducerKit) as never }) as never,
	}
}
