/**
 * The rewrite law (`docs/architecture/evolution.md` §5),
 * over generated histories: a history realised in a memory store, rewritten
 * by a transform (`Rewrite.plan`), applied to an empty memory copy
 * (`Rewrite.apply`) and verified there (`Rewrite.verify`).
 *
 * For every plan {@link check} says the law holds when:
 *
 * - the copy re-hashes and holds exactly the planned events, and every query
 *   of `holds` (queries that do not read what the transform changes) answers
 *   over the copy what it answers over the original, mapped through the id
 *   map, for every parameter set its `params` draws from the history;
 * - when the transform changed at least one event, the `detects` query (one
 *   that reads what the transform changes, and sees every event it changes)
 *   is caught: `verify` fails `RewriteAnswerChanged` naming it;
 * - when it changed none, no id changed.
 *
 * **How parameters are chosen.** Each query's `params` function receives the
 * original store's events (id and tag, in store order) and returns the
 * parameter sets to run, in the original's ids; `verify` maps them through the
 * id map for the copy. A query with no parameters returns `[{}]`.
 *
 * @module
 *
 * @since 0.1.0
 * @experimental
 */
import { EventStore, Model, Rewrite } from "causalog"
import { Memory } from "causalog/memory"
import type { Query } from "causalog"
import type { Registry } from "causalog"
import { Effect, Layer, Stream } from "effect"
import * as fc from "fast-check"

import * as History from "./History.js"

import type { Scope } from "effect"

/**
 * One event of the original history, as a `params` function sees it.
 *
 * @since 0.1.0
 * @experimental
 */
export interface HeldEvent {
	readonly id: string
	readonly tag: string
}

/**
 * A query of the law and how its parameter sets are drawn from the original history.
 *
 * @since 0.1.0
 * @experimental
 */
export interface LawQuery {
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the registry varies per query
	readonly query: Query<string, never, unknown, any>
	readonly params: (events: ReadonlyArray<HeldEvent>) => ReadonlyArray<unknown>
}

/**
 * A query of the law (typed by the query's parameters).
 *
 * **Example** (A query that must answer the same after a rewrite)
 *
 * ```ts
 * import { Rewrite as RewriteLaw } from "@causalog/testing/internal"
 * import { EverLoaned, Id } from "./library.js"
 *
 * // One run per book the history holds, with the ids of the original store.
 * const lent = RewriteLaw.query(EverLoaned, (events) =>
 *   events.filter((event) => event.tag === "BookAdded").map((event) => ({ book: Id("BookAdded").make(event.id) }))
 * )
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the registry varies per query
export const query = <Q extends Query<string, never, unknown, any>>(
	q: Q,
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the registry varies per query
	params: (events: ReadonlyArray<HeldEvent>) => ReadonlyArray<Q extends Query<string, infer P, unknown, any> ? P : never>
): LawQuery => ({ query: q, params })

/**
 * What the law is checked with.
 *
 * @since 0.1.0
 * @experimental
 */
export interface LawOptions {
	readonly registry: History.HistoryRegistry
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the registry varies per transform
	readonly transform: Rewrite.Transform<any, any>
	/** Queries that do not read what the transform changes: the law holds for them. */
	readonly holds: ReadonlyArray<LawQuery>
	/** A query that reads what the transform changes and sees every event it changes: the law catches it. */
	readonly detects: LawQuery
	/** The rewrite key the transform's derived salts come from. */
	readonly rewriteKey?: Uint8Array
	/** Bounds of the generated histories ({@link History.arbitrary}). */
	readonly history?: History.ArbitraryOptions
}

/**
 * The law's verdict on one history.
 *
 * @since 0.1.0
 * @experimental
 */
export type Outcome =
	| {
			readonly _tag: "Held"
			/** Events the transform changed. */
			readonly changed: number
			/** Ids that changed: the changed events and their descendants. */
			readonly aliases: number
			/** Parameter sets the `holds` queries ran with. */
			readonly runs: number
	  }
	| { readonly _tag: "Broken"; readonly reason: string }

const memory = (registry: History.HistoryRegistry) => Layer.build(Memory.layer(registry as Registry.Any))

const paramsOf = (events: ReadonlyArray<HeldEvent>) => (q: LawQuery) => Rewrite.check(q.query, q.params(events) as never)

/**
 * The law on one history plan (see the module comment).
 *
 * **Example** (Checking a transform on one history)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { History, Rewrite as RewriteLaw } from "@causalog/testing/internal"
 *
 * declare const options: RewriteLaw.LawOptions
 * declare const plan: History.HistoryPlan
 *
 * const program = Effect.gen(function* () {
 *   const outcome = yield* Effect.scoped(RewriteLaw.check(options, plan))
 *   if (outcome._tag === "Broken") console.log(outcome.reason)
 *   else console.log(`${outcome.changed} events changed, ${outcome.aliases} ids with them`)
 * })
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const check = (options: LawOptions, plan: History.HistoryPlan): Effect.Effect<Outcome, never, Scope.Scope> =>
	Effect.gen(function* () {
		const registry = options.registry as Registry.Any
		const original = yield* memory(options.registry)
		yield* Effect.provide(History.append(History.realise(options.registry, plan)), original)
		const events = yield* Effect.provide(
			Effect.gen(function* () {
				const store = yield* EventStore
				return yield* Stream.runCollect(store.queryEncoded(Model.kit(registry).Filter.tag(...Object.keys(registry.events))))
			}),
			original
		)
		const held: ReadonlyArray<HeldEvent> = Array.from(events, (node) => ({ id: node.id, tag: node.tag }))
		const rewrite = yield* Rewrite.plan(original, options.transform, {
			...(options.rewriteKey === undefined ? {} : { rewriteKey: options.rewriteKey }),
		})
		const copy = yield* memory(options.registry)
		yield* Rewrite.apply(rewrite, copy)
		const report = yield* Rewrite.verify(original, copy, rewrite, { queries: options.holds.map(paramsOf(held)) })
		const runs = report.queries.reduce((n, q) => n + q.runs, 0)
		if (rewrite.changed === 0) {
			if (rewrite.aliases.size > 0) {
				return { _tag: "Broken", reason: `no event changed, yet ${rewrite.aliases.size} ids did` } as const
			}
			return { _tag: "Held", changed: 0, aliases: 0, runs } as const
		}
		const detected = yield* Effect.flip(
			Rewrite.verify(original, copy, rewrite, { queries: [paramsOf(held)(options.detects)] })
		).pipe(
			Effect.map((error) => error._tag === "RewriteAnswerChanged" && error.query === options.detects.query.name),
			Effect.catch(() => Effect.succeed(false))
		)
		if (!detected) {
			return {
				_tag: "Broken",
				reason: `${rewrite.changed} events changed, and ${options.detects.query.name}, which reads the change, was not caught`,
			} as const
		}
		return { _tag: "Held", changed: rewrite.changed, aliases: rewrite.aliases.size, runs } as const
	}).pipe(Effect.catch((error) => Effect.succeed<Outcome>({ _tag: "Broken", reason: String(error) })))

/**
 * The law as a fast-check property over the memory store's accepted plans of
 * {@link History.arbitrary}: throws, naming the reason, on the first history
 * it does not hold for.
 *
 * **Example** (A transform that renames every member)
 *
 * ```ts
 * import * as fc from "fast-check"
 * import { Rewrite } from "causalog"
 * import { Rewrite as RewriteLaw } from "@causalog/testing/internal"
 * import { EverLoaned, Filter, Id, library, Query } from "./library.js"
 *
 * const rename = Rewrite.transform("MarkNames", {
 *   registry: library,
 *   tags: ["MemberRegistered"],
 *   map: (e) => ({ payload: { name: `${e.payload.name}!` } }),
 * })
 * const names = Query.make("Names", {
 *   description: "Every name.",
 *   params: {},
 *   sources: () => Filter.tag("MemberRegistered"),
 *   fold: (f) => f.list((e) => e.payload.name),
 *   bound: { events: 100 },
 * })
 * // `EverLoaned` reads no name, so it must answer the same; `Names` must be caught. A yes-or-no answer is
 * // chosen on purpose: the law compares a list's answer in order, and two events at the same `occurredAt`
 * // are folded by id, which a rewrite changes.
 * const books = (held: ReadonlyArray<RewriteLaw.HeldEvent>) =>
 *   held.filter((e) => e.tag === "BookAdded").map((e) => ({ book: Id("BookAdded").make(e.id) }))
 * const holds = [RewriteLaw.query(EverLoaned, books)]
 * fc.assert(RewriteLaw.property({ registry: library, transform: rename, holds, detects: RewriteLaw.query(names, () => [{}]) }))
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const property = (options: LawOptions): fc.IPropertyWithHooks<[History.HistoryPlan]> =>
	fc.property(History.accepted(options.registry, options.history).arbitrary, (plan) => {
		const outcome = Effect.runSync(Effect.scoped(check(options, plan)))
		if (outcome._tag === "Broken") throw new Error(`Rewrite law (${options.transform.name}): ${outcome.reason}`)
	})
