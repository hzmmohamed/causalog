/**
 * Differential test of filter expressions (T23): random events, random
 * expressions (leaves with tag, payload predicate, window, ids and lineage,
 * role paths through a union backlink included, under `or` and `and`). The
 * reference is `filterMatcher` over a model of the stored events; every
 * store's `query` and `count` must select exactly what it selects.
 * Memory and SQLite always run; Postgres when `GES_PG_URL` is set.
 *
 * #241's tests add "any of" leaves (`tracesToAny`) through an option the
 * three runs above do not pass. Their reference is the rewrite of each such
 * leaf as `Filter.or` of `tracesTo` leaves, one per id, read through the same
 * store (contract rule 3), not `filterMatcher`.
 *
 * `GES_DIFF_SEEDS` (default 5) datasets × `GES_DIFF_EXPRESSIONS` (default 40)
 * expressions per dataset.
 */
import { SqliteClient } from "@effect/sql-sqlite-node"
import { SqlClient } from "effect/sql"
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Layer, Schema as S, Stream } from "effect"

import { backlinkPathEntry } from "../../../causalog/src/AppendChecks.js"
import { DraftEventChain } from "../../../causalog/src/DraftEventChain.js"
import * as Registry from "../../../causalog/src/Registry.js"
import { and, or } from "../../../causalog/src/Filter.js"
import * as Filter from "../../../causalog/src/Filter.js"
import { filterMatcher } from "../../../causalog/src/FilterMatch.js"
import { EventStore } from "../../../causalog/src/EventStore.js"
import { Memory } from "../../../causalog/src/memory.js"
import { Postgres } from "../index.js"
import { Sqlite } from "@causalog/sqlite"
import { makeLineageEventFilter } from "../../../causalog/src/LineageEventFilter.js"
import { describePg, pgEnabled, TestSqlLayer } from "./postgresFixtures.js"

import type { SealedEventRegistry } from "../../../causalog/src/EventRegistry.js"
import type { MatchableEvent } from "../../../causalog/src/FilterMatch.js"
import type { FilterExpr } from "../../../causalog/src/LineageEventFilter.js"

const SEEDS = Number(process.env["GES_DIFF_SEEDS"] ?? 5)
const EXPRESSIONS = Number(process.env["GES_DIFF_EXPRESSIONS"] ?? 40)

const N = S.Struct({ n: S.Number })
const registry = Registry.define({
	Test: {
		Org: { payload: N.fields, oneFactPer: [] },
		Account: { payload: N.fields, oneFactPer: [] },
		Post: {
			payload: { n: S.Number, title: S.String, score: S.Number },
			backlinks: { org: "Org" },
			oneFactPer: ["n", "title", "score", "org"],
		},
		Shift: { payload: N.fields, backlinks: { courier: "Account", actor: "Account" }, oneFactPer: ["courier", "actor"] },
		Comment: {
			payload: { n: S.Number, text: S.String },
			backlinks: { parent: ["Post", "Shift"] },
			oneFactPer: ["n", "text", "parent"],
		},
	},
})

type Reg = typeof registry
type Tag = keyof Reg["events"] & string

const T0 = 1_700_000_000_000
const SPAN = 100_000

/** mulberry32: a small seeded PRNG, so a failure names its seed. */
const prng = (seed: number) => {
	let a = seed >>> 0
	const next = () => {
		a = (a + 0x6d2b79f5) >>> 0
		let t = a
		t = Math.imul(t ^ (t >>> 15), t | 1)
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296
	}
	const int = (n: number) => Math.floor(next() * n)
	const pick = <A>(xs: ReadonlyArray<A>): A => xs[int(xs.length)]!
	const chance = (p: number) => next() < p
	return { int, pick, chance }
}
type Rng = ReturnType<typeof prng>

/** One event to append, as the model knows it. */
interface Planned {
	readonly tag: Tag
	readonly payload: Record<string, unknown>
	/** Backlink key → index of the parent in the plan. */
	readonly parents: Readonly<Record<string, number>>
	readonly occurredAt: number
}

const plan = (rng: Rng): ReadonlyArray<Planned> => {
	const events: Array<Planned> = []
	let n = 0
	const add = (tag: Tag, payload: Record<string, unknown>, parents: Record<string, number> = {}) => {
		events.push({ tag, payload: { n: n++, ...payload }, parents, occurredAt: T0 + rng.int(SPAN) })
		return events.length - 1
	}
	const orgs = [0, 1, 2].map(() => add("Org", {}))
	const accounts = [0, 1, 2, 3].map(() => add("Account", {}))
	const posts = Array.from({ length: 15 }, () =>
		add("Post", { title: rng.pick(["a", "b", "c"]), score: rng.int(10) }, { org: rng.pick(orgs) })
	)
	const shifts = Array.from({ length: 12 }, () =>
		add("Shift", {}, { courier: rng.pick(accounts), actor: rng.pick(accounts) })
	)
	Array.from({ length: 15 }, () =>
		add("Comment", { text: rng.pick(["x", "y"]) }, { parent: rng.pick([...posts, ...shifts]) })
	)
	return events
}

/** Appends the plan, one event per chain, and returns the model of what is stored. */
const appendAll = (events: ReadonlyArray<Planned>) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		const stored: Array<MatchableEvent> = []
		for (const e of events) {
			const backlinks = Object.fromEntries(
				Object.entries(e.parents).map(([k, i]) => [k, stored[i]!.id])
			)
			const result = yield* store.append(
				DraftEventChain.make(registry).add("e", {
					tag: e.tag,
					payload: e.payload,
					backlinks,
					occurredAt: DateTime.makeUnsafe(e.occurredAt),
				} as never)
			)
			const id = String((result.ids as Record<string, string>)["e"])
			const parents = Object.entries(e.parents).map(([k, i]) => [k, stored[i]!] as const)
			stored.push({
				id,
				tag: e.tag,
				occurredAt: e.occurredAt,
				payload: e.payload,
				ancestors: parents.flatMap(([, p]) => [p.id, ...p.ancestors]),
				backlinkPaths: Object.fromEntries(
					parents.map(([k, p]) => [
						k,
						backlinkPathEntry(
							(registry.events[e.tag].backlinks as Record<string, unknown>)[k],
							p.id,
							p.tag,
							p.backlinkPaths ?? {}
						),
					])
				),
			})
		}
		return stored
	})

const idsOf = (stored: ReadonlyArray<MatchableEvent>, tag: string) =>
	stored.filter((e) => e.tag === tag).map((e) => e.id)

const randomLeaf = (rng: Rng, stored: ReadonlyArray<MatchableEvent>): FilterExpr<Reg> => {
	const tag = rng.pick<Tag>(["Org", "Account", "Post", "Shift", "Comment", "Post", "Shift", "Comment"])
	const options: Record<string, unknown> = {}
	if (rng.chance(0.5)) {
		options["payload"] =
			tag === "Post"
				? rng.pick([
						{ "==": [{ var: "title" }, rng.pick(["a", "b", "c"])] },
						{ ">=": [{ var: "score" }, rng.int(10)] },
						{
							and: [
								{ "==": [{ var: "title" }, rng.pick(["a", "b"])] },
								{ "<": [{ var: "score" }, rng.int(10)] },
							],
						},
					])
				: tag === "Comment"
					? { "==": [{ var: "text" }, rng.pick(["x", "y"])] }
					: { "<": [{ var: "n" }, rng.int(50)] }
	}
	if (rng.chance(0.3)) {
		const a = T0 + rng.int(SPAN)
		const b = a + rng.int(SPAN / 2)
		options["occurredAt"] = {
			...(rng.chance(0.8) ? { from: DateTime.makeUnsafe(a) } : {}),
			...(rng.chance(0.8) ? { to: DateTime.makeUnsafe(b) } : {}),
		}
	}
	if (rng.chance(0.15)) {
		const own = idsOf(stored, tag)
		options["ids"] = own.filter(() => rng.chance(0.4))
	}
	if (rng.chance(0.5)) {
		const org = () => rng.pick(idsOf(stored, "Org"))
		const account = () => rng.pick(idsOf(stored, "Account"))
		const role = (via: ReadonlyArray<string>) =>
			rng.chance(0.3) ? { ids: [account()], anyRole: true } : { ids: [account()], via: rng.pick(via) }
		const tracesTo =
			tag === "Post"
				? { Org: rng.chance(0.2) ? [org(), org()] : [org()] }
				: tag === "Shift"
					? { Account: role(["courier", "actor"]) }
					: tag === "Comment"
						? rng.pick([
								{ Org: [org()] },
								{ Account: role(["parent.courier", "parent.actor"]) },
								{ Post: [rng.pick(idsOf(stored, "Post"))] },
								{ Shift: [rng.pick(idsOf(stored, "Shift"))], Org: [org()] },
							])
						: undefined
		if (tracesTo !== undefined) options["tracesTo"] = tracesTo
	}
	return makeLineageEventFilter(registry, tag, options as never) as FilterExpr<Reg>
}

const randomExpr = (rng: Rng, stored: ReadonlyArray<MatchableEvent>, depth = 0): FilterExpr<Reg> => {
	if (depth >= 2 || rng.chance(0.4)) return randomLeaf(rng, stored)
	const parts = Array.from({ length: 2 + rng.int(2) }, () => randomExpr(rng, stored, depth + 1))
	return rng.chance(0.65) ? (or(...parts) as never) : (and(...parts) as never)
}

const describeExpr = (expr: FilterExpr<Reg>): unknown =>
	expr._tag === "LineageEventFilter"
		? {
				tag: expr.eventTag,
				payload: expr.payloadPredicate,
				lineage: expr.lineage,
				ids: expr.ids,
				occurredAt: expr.occurredAt && {
					from: expr.occurredAt.from && DateTime.formatIso(expr.occurredAt.from),
					to: expr.occurredAt.to && DateTime.formatIso(expr.occurredAt.to),
				},
			}
		: { [expr._tag]: expr.filters.map(describeExpr) }

/**
 * #241: what makes an "any of" leaf of a filter `Filter.tag` made, the ids
 * and the path. Only the #241 tests pass one, since only they name the new API.
 */
type AnyOf = (
	leaf: Filter.TagFilter<Reg, Tag>,
	ids: ReadonlyArray<string>,
	path: { readonly via: string } | { readonly anyRole: string }
) => FilterExpr<Reg>

/** An expression with "any of" leaves, the same with each rewritten as `Filter.or` of `tracesTo` leaves, and how many. */
interface WithRewrite {
	readonly expr: FilterExpr<Reg>
	readonly rewrite: FilterExpr<Reg>
	readonly anyLeaves: number
}

/** One to three distinct ids of `tag`, or every one of them. */
const someIds = (rng: Rng, stored: ReadonlyArray<MatchableEvent>, tag: Tag): ReadonlyArray<string> => {
	const all = idsOf(stored, tag)
	if (rng.chance(0.15)) return all
	const left = [...all]
	return Array.from({ length: 1 + rng.int(3) }, () => left.splice(rng.int(left.length), 1)[0]!)
}

/**
 * A random "any of" leaf: a tag, perhaps a predicate, a window, own ids and
 * (on a comment) a lineage of another tag, then any of some ids by one path.
 */
const randomAnyOfLeaf = (rng: Rng, stored: ReadonlyArray<MatchableEvent>, anyOf: AnyOf): WithRewrite => {
	const tag = rng.pick<Tag>(["Post", "Shift", "Comment"])
	const options: Record<string, unknown> = {}
	if (rng.chance(0.4)) {
		options["payload"] =
			tag === "Post"
				? rng.pick([
						{ "==": [{ var: "title" }, rng.pick(["a", "b", "c"])] },
						{ ">=": [{ var: "score" }, rng.int(10)] },
					])
				: tag === "Comment"
					? { "==": [{ var: "text" }, rng.pick(["x", "y"])] }
					: { "<": [{ var: "n" }, rng.int(50)] }
	}
	if (rng.chance(0.3)) {
		const a = T0 + rng.int(SPAN)
		options["occurredAt"] = { from: DateTime.makeUnsafe(a), to: DateTime.makeUnsafe(a + rng.int(SPAN / 2)) }
	}
	let leaf = Filter.tag(registry, tag) as unknown as Filter.TagFilter<Reg, Tag>
	if (options["payload"] !== undefined) leaf = leaf.wherePredicate(options["payload"] as never)
	if (options["occurredAt"] !== undefined) leaf = leaf.within(options["occurredAt"] as never)
	if (rng.chance(0.15)) leaf = leaf.only(...(idsOf(stored, tag).filter(() => rng.chance(0.5)) as never[]))
	const [ancestor, path]: readonly [Tag, { readonly via: string } | { readonly anyRole: string }] =
		tag === "Post"
			? ["Org", { via: "org" }]
			: tag === "Shift"
				? rng.chance(0.3)
					? ["Account", { anyRole: "Account" }]
					: ["Account", { via: rng.pick(["courier", "actor"]) }]
				: rng.pick<readonly [Tag, { readonly via: string } | { readonly anyRole: string }]>([
						["Org", { via: "parent.org" }],
						["Org", { anyRole: "Org" }],
						["Account", { via: rng.pick(["parent.courier", "parent.actor"]) }],
						["Account", { anyRole: "Account" }],
						["Post", { anyRole: "Post" }],
						["Shift", { anyRole: "Shift" }],
					])
	// A comment's "any of" its posts may also trace to one org: every lineage holds.
	if (ancestor === "Post" && rng.chance(0.4))
		leaf = leaf.tracesTo(rng.pick(idsOf(stored, "Org")) as never, { via: "parent.org" } as never)
	const ids = someIds(rng, stored, ancestor)
	return {
		expr: anyOf(leaf, ids, path),
		rewrite: or(...ids.map((id) => leaf.tracesTo(id as never, path as never))) as never,
		anyLeaves: 1,
	}
}

/** `randomExpr` with half its leaves "any of" leaves, and its rewrite. */
const randomExprWithAnyOf = (
	rng: Rng,
	stored: ReadonlyArray<MatchableEvent>,
	anyOf: AnyOf,
	depth = 0
): WithRewrite => {
	if (depth >= 2 || rng.chance(0.4)) {
		if (rng.chance(0.5)) return randomAnyOfLeaf(rng, stored, anyOf)
		const leaf = randomLeaf(rng, stored)
		return { expr: leaf, rewrite: leaf, anyLeaves: 0 }
	}
	const parts = Array.from({ length: 2 + rng.int(2) }, () => randomExprWithAnyOf(rng, stored, anyOf, depth + 1))
	const combine = rng.chance(0.65) ? or : and
	return {
		expr: combine(...parts.map((p) => p.expr)) as never,
		rewrite: combine(...parts.map((p) => p.rewrite)) as never,
		anyLeaves: parts.reduce((n, p) => n + p.anyLeaves, 0),
	}
}

/** The ids a store's `query` selects, sorted, and its `count`. */
const selected = (store: EventStore["Service"], expr: FilterExpr<Reg>) =>
	Effect.gen(function* () {
		const read = Array.from(yield* store.query(expr).pipe(Effect.flatMap(Stream.runCollect)))
			.map((e) => String(e.id))
			.sort()
		const count = yield* store.count(expr)
		return { ids: read, count }
	})

/**
 * Every seed's dataset and expressions against one store: how many were
 * checked, how many selected an event, and how many "any of" leaves they had.
 * With `anyOf` (#241's tests), half the leaves are "any of" leaves and the
 * reference is the store's own read of the rewrite; without it, `filterMatcher`.
 */
const differential = (layer: () => Layer.Layer<EventStore, unknown>, anyOf?: AnyOf) =>
	Effect.gen(function* () {
		let checked = 0
		let nonEmpty = 0
		let anyLeaves = 0
		for (let seed = 1; seed <= SEEDS; seed++) {
			const rng = prng(seed)
			yield* Effect.gen(function* () {
				const store = yield* EventStore
				const stored = yield* appendAll(plan(rng))
				for (let i = 0; i < EXPRESSIONS; i++) {
					if (anyOf !== undefined) {
						const { expr, rewrite, anyLeaves: leaves } = randomExprWithAnyOf(rng, stored, anyOf)
						const reference = yield* selected(store, rewrite)
						const actual = yield* selected(store, expr)
						const context = { seed, expression: i, rewrite: describeExpr(rewrite) }
						expect({ ...context, ...actual }).toEqual({ ...context, ...reference })
						checked++
						anyLeaves += leaves
						if (reference.count > 0) nonEmpty++
						continue
					}
					const expr = randomExpr(rng, stored)
					const matches = filterMatcher(expr)
					const expected = stored.filter((e) => matches(e)).map((e) => e.id).sort()
					const read = Array.from(
						yield* store.query(expr).pipe(Effect.flatMap(Stream.runCollect))
					)
						.map((e) => String(e.id))
						.sort()
					const count = yield* store.count(expr)
					const context = { seed, expression: i, expr: describeExpr(expr) }
					expect({ ...context, ids: read }).toEqual({ ...context, ids: expected })
					expect({ ...context, count }).toEqual({ ...context, count: expected.length })
					checked++
					if (expected.length > 0) nonEmpty++
				}
			}).pipe(Effect.provide(layer()))
		}
		return { checked, nonEmpty, anyLeaves }
	})

const memoryLayer = () => Memory.layer(registry as unknown as SealedEventRegistry)

/** A fresh in-memory database per dataset. */
const sqliteLayer = () =>
	Sqlite.layer(registry as unknown as SealedEventRegistry).pipe(
		Layer.provide(SqliteClient.layer({ filename: ":memory:" }))
	)

const postgresLayer = () =>
	Postgres.layer(registry as unknown as SealedEventRegistry, {
		tableName: "filter_differential_events",
	}).pipe(
		Layer.provideMerge(TestSqlLayer),
		Layer.tap((context) =>
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient
				yield* sql`DELETE FROM ${sql("filter_differential_events")}`
			}).pipe(Effect.provide(context), Effect.orDie)
		)
	)

describe("filter expressions: stores agree with filterMatcher (differential)", () => {
	it.live(
		"memory",
		() =>
			Effect.map(differential(memoryLayer), ({ checked, nonEmpty }) => {
				console.log(
					`differential (memory): ${checked} expressions agree (${SEEDS} seeds; ${nonEmpty} select at least one event)`
				)
				expect(checked).toBe(SEEDS * EXPRESSIONS)
			}),
		120_000
	)

	it.live(
		"SQLite",
		() =>
			Effect.map(differential(sqliteLayer as never), ({ checked, nonEmpty }) => {
				console.log(
					`differential (SQLite): ${checked} expressions agree (${SEEDS} seeds; ${nonEmpty} select at least one event)`
				)
				expect(checked).toBe(SEEDS * EXPRESSIONS)
			}),
		120_000
	)

	it.live.skipIf(!pgEnabled)(
		"Postgres",
		() =>
			Effect.map(differential(postgresLayer as never), ({ checked, nonEmpty }) => {
				console.log(
					`differential (Postgres): ${checked} expressions agree (${SEEDS} seeds; ${nonEmpty} select at least one event)`
				)
				expect(checked).toBe(SEEDS * EXPRESSIONS)
			}),
		300_000
	)
})

// #241: the "any of" lineage leaf (A08). Its meaning is the or of its
// traces-to leaves, one per id (contract rule 3): each store reads an
// expression with such leaves as it reads the rewrite.
describe("#241: the traces-to-any leaf: stores agree with its rewrite as an or (differential)", () => {
	it.live(
		"#241: memory: a traces-to-any leaf selects what the or of its traces-to leaves selects",
		() => {
			const anyOf: AnyOf = (leaf, ids, path) => leaf.tracesToAny(ids as never, path as never)
			return Effect.map(differential(memoryLayer, anyOf), ({ checked, nonEmpty, anyLeaves }) => {
				expect(checked).toBe(SEEDS * EXPRESSIONS)
				expect(anyLeaves).toBeGreaterThanOrEqual((SEEDS * EXPRESSIONS) / 2)
				expect(nonEmpty).toBeGreaterThan(0)
			})
		},
		120_000
	)

	it.live(
		"#241: SQLite: a traces-to-any leaf selects what the or of its traces-to leaves selects",
		() => {
			const anyOf: AnyOf = (leaf, ids, path) => leaf.tracesToAny(ids as never, path as never)
			return Effect.map(differential(sqliteLayer as never, anyOf), ({ checked, nonEmpty, anyLeaves }) => {
				expect(checked).toBe(SEEDS * EXPRESSIONS)
				expect(anyLeaves).toBeGreaterThanOrEqual((SEEDS * EXPRESSIONS) / 2)
				expect(nonEmpty).toBeGreaterThan(0)
			})
		},
		120_000
	)
})

describePg("#241: the traces-to-any leaf: Postgres agrees with its rewrite as an or (differential)", () => {
	it.live(
		"#241: Postgres: a traces-to-any leaf selects what the or of its traces-to leaves selects",
		() => {
			const anyOf: AnyOf = (leaf, ids, path) => leaf.tracesToAny(ids as never, path as never)
			return Effect.map(differential(postgresLayer as never, anyOf), ({ checked, nonEmpty, anyLeaves }) => {
				expect(checked).toBe(SEEDS * EXPRESSIONS)
				expect(anyLeaves).toBeGreaterThanOrEqual((SEEDS * EXPRESSIONS) / 2)
				expect(nonEmpty).toBeGreaterThan(0)
			})
		},
		300_000
	)
})
