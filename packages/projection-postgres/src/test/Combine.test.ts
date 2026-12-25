/**
 * The intent algebra as properties (projector runtime plan P0.3; closed in
 * T36a): for any multiset of intents, every permutation and every batching
 * gives the same `ModelTable`, and a combined batch equals its intents applied
 * one by one. No arrival condition: creations, deletes and writes come in any
 * order.
 */
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Match, pipe } from "effect"
import * as fc from "fast-check"
import * as Arr from "effect/Array"

import { combine, describe as describeBatch, merge } from "../../../projection/src/Combine.js"
import type { Batch, BatchItem } from "../../../projection/src/Combine.js"
import { del, delta, insert, undo, upsert } from "../../../projection/src/Intent.js"
import { restate } from "../SqlIntent.js"
import type { Stamp } from "../../../projection/src/Intent.js"
import * as ModelTable from "../../../projection/src/internal/ModelTable.js"

const RUNS = 1000
const TABLE = "t"
const KEYS = ["k1", "k2", "k3", "k4", "k5"] as const

const stampAt = (seconds: number, event: string): Stamp => ({
	at: DateTime.makeUnsafe(seconds * 1000),
	event,
})

type Op =
	| {
			readonly t: "write"
			readonly group: "name" | "basis"
			readonly value: string
			readonly at: number
			readonly creates: boolean
	  }
	| { readonly t: "delete"; readonly at: number }
	| { readonly t: "delta"; readonly ev: number }
	| { readonly t: "undo"; readonly ev: number }

const opArb: fc.Arbitrary<Op> = fc.oneof(
	{
		weight: 5,
		arbitrary: fc.record({
			t: fc.constant("write" as const),
			group: fc.constantFrom("name" as const, "basis" as const),
			value: fc.constantFrom("a", "b", "c"),
			at: fc.integer({ min: 0, max: 4 }),
			creates: fc.boolean(),
		}),
	},
	{
		weight: 2,
		arbitrary: fc.record({ t: fc.constant("delete" as const), at: fc.integer({ min: 0, max: 4 }) }),
	},
	{
		weight: 3,
		arbitrary: fc.record({ t: fc.constant("delta" as const), ev: fc.integer({ min: 0, max: 5 }) }),
	},
	{
		weight: 1,
		arbitrary: fc.record({ t: fc.constant("undo" as const), ev: fc.integer({ min: 0, max: 5 }) }),
	}
)

/**
 * An event contributes one vector per key (the algebra's precondition): the
 * vector is a function of the event and the key.
 */
const vectorOf = (ev: number, k: string) => ({ n: ((ev * 7 + k.length * 3) % 11) - 5, m: ev % 4 })

/**
 * Event ids are unique per intent within a namespace (one event writes a
 * group of a key once); delta events come from a pool shared across
 * namespaces, so a batch redelivers and undoes contributions the starting rows
 * already hold. Stamps tie on `at` often (five seconds).
 */
const opIntent = (ns: string, k: string, op: Op, i: number): BatchItem =>
	pipe(
		Match.value(op),
		Match.discriminatorsExhaustive("t")({
			write: (w): BatchItem =>
				upsert(TABLE, { id: k }, { [w.group]: w.value }, stampAt(w.at, `${ns}r${i}`), {
					group: w.group,
					insert: w.creates ? { created_at: w.at, defined_by: `${ns}r${i}` } : undefined,
				}),
			delete: (d): BatchItem => del(TABLE, { id: k }, stampAt(d.at, `${ns}x${i}`)),
			delta: (d): BatchItem => delta(TABLE, { id: k }, vectorOf(d.ev, k), `p${d.ev}`),
			undo: (u): BatchItem => undo(TABLE, { id: k }, `p${u.ev}`),
		})
	)

const intentsArb = (ns: string): fc.Arbitrary<ReadonlyArray<BatchItem>> =>
	fc
		.array(fc.record({ k: fc.integer({ min: 0, max: KEYS.length - 1 }), op: opArb }), {
			maxLength: 40,
		})
		.map((ops) => Arr.map(ops, ({ k, op }, i) => opIntent(ns, KEYS[k]!, op, i)))

/** Starting rows: another namespace applied one by one. */
const rowsArb = intentsArb("P").map((prefix) => ModelTable.applyAll(ModelTable.empty, prefix))

/** A multiset of intents, one permutation of it and one batching of that permutation. */
const reorderedArb = fc.tuple(rowsArb, intentsArb("Q")).chain(([rows0, xs]) =>
	fc.record({
		rows0: fc.constant(rows0),
		xs: fc.constant(xs),
		permuted: fc.shuffledSubarray([...xs], { minLength: xs.length, maxLength: xs.length }),
		cuts: fc.array(fc.boolean(), { minLength: xs.length, maxLength: xs.length }),
	})
)

/** Splits `xs` before every index whose cut is set. */
const batchesOf = <A>(xs: ReadonlyArray<A>, cuts: ReadonlyArray<boolean>) =>
	Arr.reduce(xs, [] as Array<Array<A>>, (acc, x, i) => {
		if (acc.length === 0 || cuts[i] === true) acc.push([x])
		else acc[acc.length - 1]!.push(x)
		return acc
	})

const applyBatches = (rows0: ModelTable.Model, batches: ReadonlyArray<Batch>) =>
	Arr.reduce(batches, rows0, ModelTable.applyBatch)

const property = <T>(arb: fc.Arbitrary<T>, check: (t: T) => void) =>
	Effect.sync(() => fc.assert(fc.property(arb, check), { numRuns: RUNS }))

describe("intent algebra: properties", () => {
	// Generated cases can pass vitest's 5 s default on CI's busy runner; 30 s is explicit (#427, #417).
	it.effect("permutation law: every permutation and every batching gives the same ModelTable", () =>
		property(reorderedArb, ({ rows0, xs, permuted, cuts }) => {
			const expected = ModelTable.state(ModelTable.applyAll(rows0, xs))
			// One by one, in another order.
			expect(ModelTable.state(ModelTable.applyAll(rows0, permuted))).toEqual(expected)
			// In batches, each combined.
			const batched = applyBatches(rows0, Arr.map(batchesOf(permuted, cuts), combine))
			expect(ModelTable.state(batched)).toEqual(expected)
			expect(ModelTable.rows(batched, { log: true })).toEqual(
				ModelTable.rows(ModelTable.applyAll(rows0, xs), { log: true })
			)
		}),
		30_000
	)

	it.effect("sequential equivalence: applyBatch(rows, combine(xs)) == fold(apply, rows, xs)", () =>
		property(fc.tuple(rowsArb, intentsArb("Q")), ([rows0, xs]) => {
			expect(ModelTable.state(ModelTable.applyBatch(rows0, combine(xs)))).toEqual(
				ModelTable.state(ModelTable.applyAll(rows0, xs))
			)
		}),
		30_000
	)

	it.effect("idempotence: combine(xs ++ xs) applied == combine(xs) applied", () =>
		property(fc.tuple(rowsArb, intentsArb("Q")), ([rows0, xs]) => {
			expect(ModelTable.state(ModelTable.applyBatch(rows0, combine([...xs, ...xs])))).toEqual(
				ModelTable.state(ModelTable.applyBatch(rows0, combine(xs)))
			)
		}),
		30_000
	)

	it.effect("merge is associative and commutative on data: the batch boundary does not matter", () =>
		property(fc.tuple(intentsArb("Q"), fc.nat()), ([xs, n]) => {
			const [a, b] = Arr.splitAt(xs, xs.length === 0 ? 0 : n % (xs.length + 1))
			const whole = describeBatch(combine(xs))
			expect(describeBatch(merge(combine(a), combine(b)))).toEqual(whole)
			expect(describeBatch(merge(combine(b), combine(a)))).toEqual(whole)
		}),
		30_000
	)

	it.effect("undo is the inverse of the delta it undoes, in one batch or across two", () =>
		property(
			fc.tuple(
				rowsArb,
				fc.constantFrom(...KEYS),
				fc.integer({ min: -9, max: 9 }),
				fc.integer({ min: 0, max: 9 })
			),
			([rows0, k, n, m]) => {
				const add = delta(TABLE, { id: k }, { n, m }, "fresh")
				const sub = undo(TABLE, { id: k }, "fresh")
				const visible = ModelTable.rows(rows0)
				expect(ModelTable.rows(ModelTable.applyBatch(rows0, combine([add, sub])))).toEqual(visible)
				expect(ModelTable.rows(ModelTable.applyBatch(rows0, combine([sub, add])))).toEqual(visible)
				expect(
					ModelTable.rows(
						ModelTable.applyBatch(ModelTable.applyBatch(rows0, combine([add])), combine([sub]))
					)
				).toEqual(visible)
			}
		),
		30_000
	)
})

// ============================================================================
// A delete resets the groups it dominates (T36c)
// ============================================================================

/** `t` as the stored table declares it: two stamped groups, `basis` with a default, a touch column. */
const shapeT: ModelTable.TableShape = {
	lww: ["name", "basis"],
	stamps: {
		name: { at: "name_at", event: "name_event" },
		basis: { at: "basis_at", event: "basis_event" },
	},
	groupColumns: { name: ["name"], basis: ["basis"] },
	touch: "updated_at",
	columns: [{ name: "id" }, { name: "name" }, { name: "basis", default: "'none'::text" }, { name: "updated_at" }],
}

/**
 * A key's life around a delete: maybe created, each group written before
 * the delete, the delete, a write of one group stamped after it (a revival)
 * and stale writes of either group stamped at or below it; in any arrival
 * order, cut into batches.
 */
const revivalArb = fc
	.record({
		created: fc.option(fc.integer({ min: 0, max: 3 }), { nil: undefined }),
		before: fc.tuple(fc.integer({ min: 0, max: 3 }), fc.integer({ min: 0, max: 3 })),
		deleted: fc.integer({ min: 3, max: 5 }),
		revive: fc.constantFrom("name" as const, "basis" as const),
		revivedAfter: fc.integer({ min: 1, max: 3 }),
		stale: fc.array(
			fc.record({ group: fc.constantFrom("name" as const, "basis" as const), below: fc.integer({ min: 0, max: 3 }) }),
			{ maxLength: 2 }
		),
	})
	.chain((life) => {
		const key = { id: "k1" }
		const write = (group: "name" | "basis", at: number, event: string, creates = false) =>
			upsert(TABLE, key, { [group]: `${group}@${at}` }, stampAt(at, event), {
				group,
				insert: creates ? { created_at: at } : undefined,
			})
		const revivedAt = life.deleted + life.revivedAfter
		const xs: ReadonlyArray<BatchItem> = [
			...(life.created === undefined ? [] : [write("name", life.created, "c", true)]),
			write("name", life.before[0], "bn"),
			write("basis", life.before[1], "bb"),
			del(TABLE, key, stampAt(life.deleted, "x")),
			write(life.revive, revivedAt, "r"),
			...Arr.map(life.stale, (s, i) => write(s.group, Math.max(0, life.deleted - s.below), `s${i}`)),
		]
		return fc
			.record({
				arrival: fc.shuffledSubarray([...xs], { minLength: xs.length, maxLength: xs.length }),
				cuts: fc.array(fc.boolean(), { minLength: xs.length, maxLength: xs.length }),
			})
			.map(({ arrival, cuts }) => ({ life, revivedAt, batches: batchesOf(arrival, cuts) }))
	})

describe("intent algebra: a delete resets the groups it dominates (T36c)", () => {
	it.effect(
		"a revival by one group reads the other empty (default or null, stamp (-infinity, '')), in every arrival order and batching",
		() =>
			property(revivalArb, ({ life, revivedAt, batches }) => {
				const model = applyBatches(ModelTable.empty, Arr.map(batches, combine))
				const one = ModelTable.applyAll(ModelTable.empty, Arr.flatten(batches))
				const rows = ModelTable.rows(model, { tables: { [TABLE]: shapeT } })
				expect(ModelTable.rows(one, { tables: { [TABLE]: shapeT } })).toEqual(rows)
				if (life.created === undefined) {
					// Never created: a shadow row, hidden.
					expect(rows).toEqual([])
					return
				}
				const other = life.revive === "name" ? "basis" : "name"
				expect(rows).toEqual([
					{
						table: TABLE,
						key: '[["id","k1"]]',
						lww: {
							created_at: life.created,
							[life.revive]: `${life.revive}@${revivedAt}`,
							[`${life.revive}_at`]: revivedAt * 1000,
							[`${life.revive}_event`]: "r",
							[other]: other === "basis" ? { default: "'none'::text" } : null,
							[`${other}_at`]: ModelTable.UNWRITTEN_AT,
							[`${other}_event`]: "",
							updated_at: revivedAt * 1000,
						},
						counters: null,
					},
				])
			}),
		30_000
	)

	it.effect("a write of a group leaves out none of its columns: an omitted one reads empty", () =>
		Effect.sync(() => {
			const key = { id: "k1" }
			const shape: ModelTable.TableShape = {
				...shapeT,
				lww: ["row"],
				stamps: { row: { at: "row_at", event: "row_event" } },
				groupColumns: { row: ["name", "basis"] },
			}
			const xs = [
				upsert(TABLE, key, { name: "a", basis: "b" }, stampAt(1, "e1"), { insert: { created_at: 1 } }),
				upsert(TABLE, key, { name: "c" }, stampAt(2, "e2")),
			]
			for (const order of [xs, Arr.reverse(xs)]) {
				expect(
					ModelTable.rows(ModelTable.applyAll(ModelTable.empty, order), { tables: { [TABLE]: shape } })[0]?.lww
				).toEqual({
					created_at: 1,
					name: "c",
					basis: { default: "'none'::text" },
					row_at: 2000,
					row_event: "e2",
					updated_at: 2000,
				})
			}
		})
	)
})

/** Every order and every batching of `xs` (small `xs` only): the rows each gives. */
const everyArrival = (xs: ReadonlyArray<BatchItem>) => {
	const permutations = (ys: ReadonlyArray<BatchItem>): ReadonlyArray<ReadonlyArray<BatchItem>> =>
		ys.length <= 1
			? [ys]
			: Arr.flatMap(ys, (y, i) =>
					Arr.map(permutations([...ys.slice(0, i), ...ys.slice(i + 1)]), (rest) => [y, ...rest])
				)
	const cutsOf = (n: number): ReadonlyArray<ReadonlyArray<boolean>> =>
		n === 0 ? [[]] : Arr.flatMap(cutsOf(n - 1), (c) => [[...c, false], [...c, true]])
	return Arr.flatMap(permutations(xs), (p) =>
		Arr.map(cutsOf(p.length), (cuts) =>
			ModelTable.rows(applyBatches(ModelTable.empty, Arr.map(batchesOf(p, cuts), combine)))
		)
	)
}

describe("intent algebra: examples", () => {
	const key = { id: "k1" }
	const define = upsert(TABLE, key, { name: "defined" }, stampAt(0, "a"), {
		group: "name",
		insert: { created_at: 0 },
	})

	// B12: deletes carried no stamp, so an older upsert arriving in a later
	// batch than the delete recreated the row.
	it.effect("regression (B12): an upsert older than the delete, arriving later, does not resurrect the row", () =>
		Effect.sync(() => {
			const created = upsert(TABLE, key, { name: "x" }, stampAt(1, "e1"), {
				group: "name",
				insert: { created_at: 1 },
			})
			const deleted = del(TABLE, key, stampAt(3, "e3"))
			const lateCreate = upsert(TABLE, key, { name: "late" }, stampAt(2, "e2"), {
				group: "name",
				insert: { created_at: 2 },
			})
			const lateWrite = upsert(TABLE, key, { basis: "late" }, stampAt(2, "e2b"), { group: "basis" })
			const twoBatches = applyBatches(ModelTable.empty, [
				combine([created, deleted]),
				combine([lateCreate, lateWrite]),
			])
			expect(ModelTable.rows(twoBatches)).toEqual([])
			// And in every order and batching.
			for (const rows of everyArrival([created, deleted, lateCreate, lateWrite])) {
				expect(rows).toEqual([])
			}
		})
	)

	it.effect("a write newer than the delete revives the row; groups not written since read as unwritten", () =>
		Effect.sync(() => {
			const xs = [
				define,
				upsert(TABLE, key, { basis: "old" }, stampAt(1, "b1"), { group: "basis" }),
				del(TABLE, key, stampAt(2, "x")),
				upsert(TABLE, key, { name: "revived" }, stampAt(3, "r"), { group: "name" }),
			]
			for (const rows of everyArrival(xs)) {
				expect(rows).toEqual([
					{
						table: TABLE,
						key: '[["id","k1"]]',
						lww: { created_at: 0, name: "revived", name_at: 3000, name_event: "r" },
						counters: null,
					},
				])
			}
		})
	)

	it.effect("an upsert before its row exists makes a shadow row the creating intent completes", () =>
		Effect.sync(() => {
			const early = upsert(TABLE, key, { basis: "early" }, stampAt(2, "b"), { group: "basis" })
			const shadow = ModelTable.applyAll(ModelTable.empty, [early])
			expect(ModelTable.rows(shadow)).toEqual([])
			expect(ModelTable.shadows(shadow)).toEqual({ [TABLE]: 1 })
			const completed = ModelTable.applyAll(shadow, [define])
			expect(ModelTable.shadows(completed)).toEqual({})
			expect(ModelTable.rows(completed)[0]?.lww).toEqual({
				created_at: 0,
				name: "defined",
				name_at: 0,
				name_event: "a",
				basis: "early",
				basis_at: 2000,
				basis_event: "b",
			})
		})
	)

	it.effect("insert-only columns resolve by minimum stamp", () =>
		Effect.sync(() => {
			const later = insert(TABLE, key, { created_at: 5, defined_by: "late" }, stampAt(5, "z"))
			const earlier = insert(TABLE, key, { created_at: 1, defined_by: "early" }, stampAt(1, "y"))
			for (const rows of everyArrival([later, earlier])) {
				expect(rows[0]?.lww).toMatchObject({ created_at: 1, defined_by: "early" })
			}
		})
	)

	it.effect("two groups on one key both survive", () =>
		Effect.sync(() => {
			const xs = [
				define,
				upsert(TABLE, key, { name: "renamed" }, stampAt(2, "r1"), { group: "name" }),
				upsert(TABLE, key, { basis: "data" }, stampAt(1, "r2"), { group: "basis" }),
			]
			expect(ModelTable.rows(ModelTable.applyBatch(ModelTable.empty, combine(xs)))).toEqual([
				{
					table: TABLE,
					key: '[["id","k1"]]',
					lww: {
						created_at: 0,
						name: "renamed",
						name_at: 2000,
						name_event: "r1",
						basis: "data",
						basis_at: 1000,
						basis_event: "r2",
					},
					counters: null,
				},
			])
		})
	)

	it.effect("the later stamp wins per group regardless of arrival order", () =>
		Effect.sync(() => {
			const late = upsert(TABLE, key, { name: "late" }, stampAt(3, "r1"), { group: "name" })
			const early = upsert(TABLE, key, { name: "early" }, stampAt(2, "r2"), { group: "name" })
			// Ties on `at` fall to the event id.
			const tie = upsert(TABLE, key, { name: "tie" }, stampAt(3, "r0"), { group: "name" })
			const one = ModelTable.rows(
				ModelTable.applyBatch(ModelTable.empty, combine([define, late, early, tie]))
			)
			const two = ModelTable.rows(
				ModelTable.applyBatch(ModelTable.empty, combine([define, tie, early, late]))
			)
			expect(one).toEqual(two)
			expect(one[0]?.lww).toMatchObject({ name: "late", name_at: 3000, name_event: "r1" })
		})
	)

	it.effect("the combined batch keeps a delete's stamp and the writes it dominates (the tombstone hides them)", () =>
		Effect.sync(() => {
			const write = upsert(TABLE, key, { name: "x" }, stampAt(3, "r1"), { group: "name" })
			const a = describeBatch(combine([del(TABLE, key, stampAt(2, "x1")), write]))
			const b = describeBatch(combine([write, del(TABLE, key, stampAt(4, "x1"))]))
			expect(JSON.stringify(a)).toContain('"r1"')
			expect(JSON.stringify(b)).toContain('"r1"')
			expect(JSON.stringify(b)).toContain('"x1"')
		})
	)

	it.effect("restates are deduped by key, in the order of their first requester", () =>
		Effect.sync(() => {
			const run = () => Effect.succeed([])
			const batch = combine([
				restate("scopes", { id: "b" }, run),
				define,
				restate("scopes", { id: "a" }, run),
				restate("scopes", { id: "b" }, run),
			])
			expect(describeBatch(batch)).toMatchObject([
				{ restates: ['scopes\u0000[["id","b"]]', 'scopes\u0000[["id","a"]]'] },
			])
		})
	)
})

// ============================================================================
// Ordered groups: `wins: "earliest"` and `rank` (QL03b, `reducers.md` §5.5)
// ============================================================================

/**
 * A reducer's warm row: `first` (earliest stamp), `lo` (least `(rank, stamp)`,
 * a `min`), `hi` (greatest `(rank, stamp)`, a `max`) and `last` (plain LWW),
 * a counter, every write carrying the same insert part. No deletes: an ordered
 * group's table takes none.
 */
type OrderedOp =
	| { readonly t: "write"; readonly group: "first" | "lo" | "hi" | "last"; readonly rank: number | string; readonly at: number }
	| { readonly t: "delta"; readonly ev: number }

const orderedOpArb: fc.Arbitrary<OrderedOp> = fc.oneof(
	{
		weight: 5,
		arbitrary: fc.record({
			t: fc.constant("write" as const),
			group: fc.constantFrom("first" as const, "lo" as const, "hi" as const, "last" as const),
			// Ranks tie often; strings include one outside the BMP and one in U+E000–U+FFFF.
			rank: fc.oneof(fc.integer({ min: -2, max: 2 }), fc.constantFrom("a", "b", "\u{1F600}", "｡")),
			at: fc.integer({ min: 0, max: 4 }),
		}),
	},
	{ weight: 2, arbitrary: fc.record({ t: fc.constant("delta" as const), ev: fc.integer({ min: 0, max: 5 }) }) }
)

const orderOf = (group: "first" | "lo" | "hi" | "last") =>
	group === "first"
		? { wins: "earliest" as const }
		: group === "lo"
			? { wins: "earliest" as const, ranked: true }
			: group === "hi"
				? { wins: "latest" as const, ranked: true }
				: { wins: "latest" as const }

const orderedIntent = (k: string, op: OrderedOp, i: number): BatchItem =>
	op.t === "delta"
		? delta(TABLE, { id: k }, { n: 1 }, `d${op.ev}`)
		: upsert(TABLE, { id: k }, { [op.group]: op.rank }, stampAt(op.at, `w${String(i).padStart(3, "0")}`), {
				group: op.group,
				insert: {},
				wins: orderOf(op.group).wins,
				...(orderOf(op.group).ranked === true ? { rank: [op.rank] } : {}),
			})

const orderedArb = fc
	.array(fc.record({ k: fc.integer({ min: 0, max: 2 }), op: orderedOpArb }), { maxLength: 40 })
	.map((ops) => Arr.map(ops, ({ k, op }, i) => orderedIntent(KEYS[k]!, op, i)))
	.chain((xs) =>
		fc.record({
			xs: fc.constant(xs),
			permuted: fc.shuffledSubarray([...xs], { minLength: xs.length, maxLength: xs.length }),
			cuts: fc.array(fc.boolean(), { minLength: xs.length, maxLength: xs.length }),
		})
	)

/** The oracle: per key and group, the chosen write's value, by the group's order over every write. */
const expectedWinners = (xs: ReadonlyArray<BatchItem>) => {
	const out: Record<string, Record<string, unknown>> = {}
	const byCodePoint = (a: string, b: string) => {
		const x = [...a].map((c) => c.codePointAt(0)!)
		const y = [...b].map((c) => c.codePointAt(0)!)
		for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i]! - y[i]!
		return x.length - y.length
	}
	const cmpRank = (a: number | string, b: number | string) =>
		typeof a !== typeof b ? (typeof a === "number" ? -1 : 1) : typeof a === "number" ? (a as number) - (b as number) : byCodePoint(a as string, b as string)
	const cmpStamp = (a: Stamp, b: Stamp) =>
		a.at.epochMilliseconds - b.at.epochMilliseconds || (a.event < b.event ? -1 : a.event > b.event ? 1 : 0)
	const best: Record<string, { value: number | string; stamp: Stamp }> = {}
	for (const x of xs) {
		if (x.kind !== "upsert") continue
		const value = x.set[x.group] as number | string
		const id = `${String(x.key["id"])}\u0000${x.group}`
		const had = best[id]
		const order = orderOf(x.group as "first")
		const c =
			had === undefined
				? 1
				: (order.ranked === true ? cmpRank(value, had.value) : 0) || cmpStamp(x.stamp, had.stamp)
		if (had === undefined || (order.wins === "earliest" ? c < 0 : c > 0)) best[id] = { value, stamp: x.stamp }
	}
	for (const [id, { value }] of Object.entries(best)) {
		const [k, group] = id.split("\u0000") as [string, string]
		out[k] = { ...out[k], [group]: value }
	}
	return out
}

describe("intent algebra: ordered groups (QL03b)", () => {
	it.effect("every permutation and batching gives the same ModelTable, whose groups hold the oracle's winners", () =>
		property(orderedArb, ({ xs, permuted, cuts }) => {
			const expected = ModelTable.applyAll(ModelTable.empty, xs)
			expect(ModelTable.state(ModelTable.applyAll(ModelTable.empty, permuted))).toEqual(ModelTable.state(expected))
			const batched = applyBatches(ModelTable.empty, Arr.map(batchesOf(permuted, cuts), combine))
			expect(ModelTable.state(batched)).toEqual(ModelTable.state(expected))
			const winners = Object.fromEntries(
				Arr.map(
					Arr.filter(ModelTable.rows(batched), (r) => r.lww !== null),
					(r) => [
						JSON.parse(r.key)[0][1] as string,
						Object.fromEntries(
							Arr.filter(Object.entries(r.lww!), ([c]) => ["first", "lo", "hi", "last"].includes(c))
						),
					]
				)
			)
			expect(winners).toEqual(expectedWinners(xs))
		}),
		30_000
	)

	it("a rank decides before the stamp; earliest takes the least", () => {
		const w = (group: "lo" | "hi" | "first", rank: number, at: number, ev: string) =>
			upsert(TABLE, { id: "k" }, { [group]: rank }, stampAt(at, ev), {
				group,
				insert: {},
				wins: orderOf(group).wins,
				...(orderOf(group).ranked === true ? { rank: [rank] } : {}),
			})
		const model = ModelTable.applyAll(ModelTable.empty, [
			w("lo", 2, 0, "e1"),
			w("lo", 1, 9, "e2"),
			w("hi", 1, 9, "e3"),
			w("hi", 2, 0, "e4"),
			w("first", 7, 5, "e5"),
			w("first", 8, 1, "e6"),
		])
		expect(ModelTable.rows(model)[0]!.lww).toMatchObject({ lo: 1, lo_event: "e2", hi: 2, hi_event: "e4", first: 8 })
	})
})
