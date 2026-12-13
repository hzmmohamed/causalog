/**
 * Ordered stamp groups on Postgres (QL03b, `reducers.md` §5.5): `wins:
 * "earliest"` and `rank`, through both emitters (the DDL string's statements
 * and the effect-qb plans) and on a plain table beside deltas. Any multiset of
 * writes, in any arrival order and batching, gives the table `ModelTable`
 * reads (the permutation law of `Emit.pg.test.ts`, extended); a delete on a
 * table with an ordered group is refused (`ORDERED_DELETE`), which is why the
 * revival law does not extend to them. Runs with `GES_PG_URL` set.
 */
import { expect, it } from "@effect/vitest"
import { SqlClient } from "effect/sql"
import { DateTime, Effect, HashMap, Result } from "effect"
import * as fc from "fast-check"

import { describePg } from "../postgresFixtures.js"
import { combine } from "../../../../graph-eventstore/src/projector/Combine.js"
import type { BatchItem } from "../../../../graph-eventstore/src/projector/Combine.js"
import { ddl } from "../../../../graph-eventstore/src/projector/Ddl.js"
import * as Declaration from "../../../../graph-eventstore/src/projector/Declaration.js"
import * as Emit from "../../../../graph-eventstore/src/projector/Emit.js"
import { del, delta, insert, keyString, upsert } from "../../../../graph-eventstore/src/projector/Intent.js"
import * as ModelTable from "../../../../graph-eventstore/src/projector/internal/ModelTable.js"
import * as QbTable from "../../../../graph-eventstore/src/projector/qb/QbTable.js"
import { install } from "../../../../graph-eventstore/src/projector/Setup.js"
import { appliedLogName } from "../../../../graph-eventstore/src/projector/statements/Delta.js"
import * as Tombstone from "../../../../graph-eventstore/src/projector/Tombstone.js"
import * as QbIntentTable from "../../../../graph-eventstore/src/test/projector/QbIntentTable.js"
import * as ProjectorTesting from "../../../../graph-eventstore/src/projector/testing.js"

const RUNS = 100

const options: Declaration.TableOptions = {
	lww: [
		{ group: "first", columns: ["first"], wins: "earliest" },
		{ group: "lo", columns: ["lo", "lo_r"], wins: "earliest", rank: ["lo_r"] },
		{ group: "hi", columns: ["hi", "hi_r"], rank: ["hi_r"] },
		{ group: "last", columns: ["last"] },
	],
}

const declarations = [
	["DDL strings (tombstoned)", [Declaration.table("o", ddl`CREATE TABLE o (id TEXT PRIMARY KEY, first TEXT, lo TEXT, lo_r TEXT, hi TEXT, hi_r INTEGER, last TEXT)`, options)]],
	["effect-qb plans (tombstoned)", [QbTable.item(QbIntentTable.o, options)]],
	[
		"DDL strings (plain, beside deltas)",
		[
			Declaration.table("o", ddl`CREATE TABLE o (id TEXT PRIMARY KEY, first TEXT, lo TEXT, lo_r TEXT, hi TEXT, hi_r INTEGER, last TEXT, n BIGINT NOT NULL DEFAULT 0)`, {
				...options,
				deltas: { undo: true },
			}),
		],
	],
] as const

const KEYS = ["k1", "k2", "k3"] as const
const RANKS = ["b", "a-\u{1F600}", "a-｡", "Z"] as const

const writeArb: fc.Arbitrary<Write> = fc.oneof(
	{
		weight: 5,
		arbitrary: fc.record({
			t: fc.constant("write" as const),
			k: fc.constantFrom(...KEYS),
			group: fc.constantFrom("first" as const, "lo" as const, "hi" as const, "last" as const),
			rank: fc.integer({ min: 0, max: 3 }),
			at: fc.integer({ min: 0, max: 4 }),
		}),
	},
	{ weight: 1, arbitrary: fc.record({ t: fc.constant("delta" as const), k: fc.constantFrom(...KEYS), ev: fc.integer({ min: 0, max: 5 }) }) }
)

type Write =
	| { readonly t: "write"; readonly k: string; readonly group: "first" | "lo" | "hi" | "last"; readonly rank: number; readonly at: number }
	| { readonly t: "delta"; readonly k: string; readonly ev: number }

/** A write of one group, or a delta beside the key's creating insert (as a reducer's warm row has, §5.2). */
const intentOf = (w: Write, i: number, withDeltas: boolean): ReadonlyArray<BatchItem> => {
	const ev = `e${String(i).padStart(3, "0")}`
	if (w.t === "delta")
		return withDeltas
			? [insert("o", { id: w.k }, {}, { at: DateTime.makeUnsafe(1_700_000_000_000 + 1_000 * w.ev), event: `d${w.ev}` }), delta("o", { id: w.k }, { n: 1 }, `d${w.ev}`)]
			: []
	const stamp = { at: DateTime.makeUnsafe(1_700_000_000_000 + 1_000 * w.at), event: ev }
	const value = `${w.group}:${ev}`
	switch (w.group) {
		case "first":
			return [upsert("o", { id: w.k }, { first: value }, stamp, { group: "first", insert: {}, wins: "earliest" })]
		case "lo":
			return [upsert("o", { id: w.k }, { lo: value, lo_r: RANKS[w.rank]! }, stamp, { group: "lo", insert: {}, wins: "earliest", rank: [RANKS[w.rank]!] })]
		case "hi":
			return [upsert("o", { id: w.k }, { hi: value, hi_r: w.rank }, stamp, { group: "hi", insert: {}, rank: [w.rank] })]
		default:
			return [upsert("o", { id: w.k }, { last: value }, stamp, { group: "last", insert: {} })]
	}
}

const caseArb = (withDeltas: boolean) =>
	fc
		.array(writeArb, { maxLength: 30 })
		.map((ws) => ws.flatMap((w, i) => intentOf(w, i, withDeltas)))
		.chain((xs) =>
			fc.record({
				xs: fc.constant(xs),
				arrival: fc.shuffledSubarray([...xs], { minLength: xs.length, maxLength: xs.length }),
				cuts: fc.array(fc.boolean(), { minLength: xs.length, maxLength: xs.length }),
			})
		)

const batchesOf = <A>(xs: ReadonlyArray<A>, cuts: ReadonlyArray<boolean>) => {
	const out: Array<Array<A>> = []
	xs.forEach((x, i) => {
		if (out.length === 0 || cuts[i] === true) out.push([x])
		else out[out.length - 1]!.push(x)
	})
	return out
}

const inSchema = <A, E, R>(schema: string, body: Effect.Effect<A, E, R>) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		sql.withTransaction(sql.unsafe(`SET LOCAL search_path TO "${schema}", public`).pipe(Effect.andThen(body)))
	)

const GROUPS = ["first", "lo", "hi", "last"] as const

/** The stored rows as `ModelTable.rows` prints them: each group's columns and stamp (`-Infinity` unwritten). */
const readRows = (schema: string, withDeltas: boolean) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		sql.unsafe<Record<string, unknown>>(
			`SELECT id, first, lo, lo_r, hi, hi_r, last, ${GROUPS.map((g) => `(extract(epoch FROM ${g}_at) * 1000)::float8 AS ${g}_at, ${g}_event`).join(", ")}${withDeltas ? ", n" : ""} FROM "${schema}".o ORDER BY id`
		).withoutTransform
	).pipe(
		Effect.map((rows) =>
			rows.map(({ id, n, ...lww }) => ({
				key: keyString({ id: id as string }),
				lww,
				...(withDeltas ? { n: Number(n) } : {}),
			}))
		)
	)

const modelRows = (model: ModelTable.Model, shape: ModelTable.TableShape, withDeltas: boolean) =>
	ModelTable.rows(model, { tables: { o: shape } })
		.filter((r) => r.lww !== null)
		.map((r) => ({ key: r.key, lww: r.lww, ...(withDeltas ? { n: r.counters?.["n"] ?? 0 } : {}) }))

describePg("ordered groups: Postgres (QL03b)", () => {
	it.effect.each(declarations)(
		"any arrival order and batching gives the table ModelTable reads (%s)",
		([, items]) =>
			ProjectorTesting.withScratchSchema("ordered", (schema) =>
				Effect.gen(function* () {
					const declaration = yield* Declaration.declare(items)
					const tables = HashMap.fromIterable(declaration.tables.map((t) => [t.name, t] as const))
					const model = HashMap.getUnsafe(tables, "o")
					const withDeltas = model.deltas !== undefined
					expect(model.tombstones).toBe(!withDeltas)
					yield* inSchema(schema, install(schema, declaration))
					const sql = yield* SqlClient.SqlClient
					const relations = [Tombstone.relationOf(model), ...(withDeltas ? [appliedLogName("o")] : [])]
					for (const { xs, arrival, cuts } of fc.sample(caseArb(withDeltas), { numRuns: RUNS, seed: 20261213 })) {
						yield* sql.unsafe(`TRUNCATE ${relations.map((r) => `"${schema}"."${r}"`).join(", ")}`)
						for (const batch of batchesOf(arrival, cuts))
							yield* inSchema(
								schema,
								Effect.forEach(combine(batch), (s) => (s._tag === "Data" ? Emit.emit(tables, s.tables, { projector: "ordered" }) : Effect.void), {
									discard: true,
								})
							)
						expect(yield* readRows(schema, withDeltas)).toEqual(
							modelRows(ModelTable.applyAll(ModelTable.empty, xs), model as unknown as ModelTable.TableShape, withDeltas)
						)
					}
				})
			).pipe(Effect.provide(ProjectorTesting.layer)),
		300_000
	)

	it.effect("a delete on a table with an ordered group, or a write out of its group's order, is refused", () =>
		Effect.gen(function* () {
			const declaration = yield* Declaration.declare(declarations[0][1])
			const tables = HashMap.fromIterable(declaration.tables.map((t) => [t.name, t] as const))
			const at = { at: DateTime.makeUnsafe(0), event: "e1" }
			const render = (xs: ReadonlyArray<BatchItem>) => {
				const [segment] = combine(xs)
				return segment?._tag === "Data" ? Emit.render(tables, segment.tables) : Result.succeed([])
			}
			const deleted = render([del("o", { id: "k1" }, at)])
			expect(Result.isFailure(deleted) && deleted.failure.reason).toBe("ORDERED_DELETE")
			const latest = render([upsert("o", { id: "k1" }, { first: "x" }, at, { group: "first", insert: {} })])
			expect(Result.isFailure(latest) && latest.failure.reason).toBe("GROUP_ORDER")
			const unranked = render([upsert("o", { id: "k1" }, { hi: "x", hi_r: 1 }, at, { group: "hi", insert: {} })])
			expect(Result.isFailure(unranked) && unranked.failure.reason).toBe("GROUP_ORDER")
		})
	)
})
