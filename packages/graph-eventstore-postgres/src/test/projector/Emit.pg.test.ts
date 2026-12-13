/**
 * The emitter against Postgres (projector runtime plan P0.4), through the SQL
 * harness (P0.6): the Postgres table equals `ModelTable` (T36a) over any
 * multiset of intents in any arrival order and batching, now that the stored
 * table keeps tombstones and shadow rows (T36b, `Tombstone.ts`); idempotence
 * of replayed batches; the array and PostGIS carriers; the tombstone
 * migration of a table created before T36b. Runs with `GES_PG_URL` set.
 */
import { describe, expect, it } from "@effect/vitest"
import { SqlClient } from "effect/sql"
import { Clock, DateTime, Effect, HashMap, HashSet, Match, Option, pipe } from "effect"
import * as fc from "fast-check"
import * as Arr from "effect/Array"
import * as Order from "effect/Order"

import { describePg } from "../postgresFixtures.js"
import type { Batch, BatchItem } from "../../../../graph-eventstore/src/projector/Combine.js"
import { combine } from "../../../../graph-eventstore/src/projector/Combine.js"
import { ddl } from "../../../../graph-eventstore/src/projector/Ddl.js"
import * as Declaration from "../../../../graph-eventstore/src/projector/Declaration.js"
import type { TableModel } from "../../../../graph-eventstore/src/projector/Declaration.js"
import * as Emit from "../../../../graph-eventstore/src/projector/Emit.js"
import { install } from "../../../../graph-eventstore/src/projector/Setup.js"
import { del, delta, keyString, undo, upsert } from "../../../../graph-eventstore/src/projector/Intent.js"
import type { Stamp } from "../../../../graph-eventstore/src/projector/Intent.js"
import * as ModelTable from "../../../../graph-eventstore/src/projector/internal/ModelTable.js"
import * as QbTable from "../../../../graph-eventstore/src/projector/qb/QbTable.js"
import * as QbIntentTable from "../../../../graph-eventstore/src/test/projector/QbIntentTable.js"
import * as ProjectorTesting from "../../../../graph-eventstore/src/projector/testing.js"

const RUNS = 100

// ============================================================================
// Intents: any multiset, in any arrival order (T36b)
// ============================================================================

const stampAt = (seconds: number, event: string): Stamp => ({
	at: DateTime.makeUnsafe(seconds * 1000),
	event,
})

const KEYS = ["k1", "k2", "k3", "k4", "k5"] as const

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
			at: fc.integer({ min: 0, max: 8 }),
			creates: fc.boolean(),
		}),
	},
	{
		weight: 3,
		arbitrary: fc.record({ t: fc.constant("delete" as const), at: fc.integer({ min: 1, max: 5 }) }),
	},
	{
		weight: 2,
		arbitrary: fc.record({ t: fc.constant("delta" as const), ev: fc.integer({ min: 0, max: 5 }) }),
	},
	{
		weight: 1,
		arbitrary: fc.record({ t: fc.constant("undo" as const), ev: fc.integer({ min: 0, max: 5 }) }),
	}
)

/** A key's creating event: both groups at second 0, the `name` group carrying the insert-only columns. */
const defineKey = (k: string): ReadonlyArray<BatchItem> => [
	upsert("t", { id: k }, { name: "defined" }, stampAt(0, `a-${k}`), {
		group: "name",
		insert: { created_at: 0, defined_by: "def" },
	}),
	upsert("t", { id: k }, { basis: "guess" }, stampAt(0, `a-${k}`), { group: "basis" }),
]

/** One vector per event and key (the algebra's precondition). */
const vectorOf = (ev: number, k: string) => ({ n: ((ev * 7 + k.length * 3) % 11) - 5, m: ev % 4 })

/**
 * One intent per op, with an event id of its own (one event writes a group of
 * a key once). A creating write carries the insert-only columns, its own
 * event as `defined_by`, so the least-stamped creation must win. Deletes are
 * stamped anywhere, before or after the writes they compete with.
 */
const opIntent = (k: string, op: Op, i: number): BatchItem =>
	pipe(
		Match.value(op),
		Match.discriminatorsExhaustive("t")({
			write: (w): BatchItem =>
				upsert("t", { id: k }, { [w.group]: w.value }, stampAt(w.at, `r${i}`), {
					group: w.group,
					insert: w.creates ? { created_at: w.at, defined_by: `r${i}` } : undefined,
				}),
			delete: (d): BatchItem => del("t", { id: k }, stampAt(d.at, `x${i}`)),
			delta: (d): BatchItem => delta("c", { id: k }, vectorOf(d.ev, k), `p${d.ev}`),
			undo: (u): BatchItem => undo("c", { id: k }, `p${u.ev}`),
		})
	)

/** Splits `xs` before every index whose cut is set. */
const batchesOf = <A>(xs: ReadonlyArray<A>, cuts: ReadonlyArray<boolean>) =>
	Arr.reduce(xs, [] as Array<Array<A>>, (acc, x, i) => {
		if (acc.length === 0 || cuts[i] === true) acc.push([x])
		else acc[acc.length - 1]!.push(x)
		return acc
	})

/**
 * A key's life around a delete: maybe created, each group written before the
 * delete, the delete, then a write stamped after it (reviving the row, with
 * the other group unwritten) and a stale write stamped before it. Random ops
 * alone rarely revive a row that has a group hidden under its tombstone.
 */
const aroundDeleteArb: fc.Arbitrary<ReadonlyArray<{ readonly k: number; readonly op: Op }>> = fc
	.record({
		k: fc.integer({ min: 0, max: KEYS.length - 1 }),
		created: fc.option(fc.integer({ min: 0, max: 4 }), { nil: undefined }),
		before: fc.tuple(fc.integer({ min: 0, max: 4 }), fc.integer({ min: 0, max: 4 })),
		deleted: fc.integer({ min: 4, max: 5 }),
		revive: fc.record({ group: fc.constantFrom("name" as const, "basis" as const), at: fc.integer({ min: 5, max: 8 }) }),
		stale: fc.record({ group: fc.constantFrom("name" as const, "basis" as const), at: fc.integer({ min: 0, max: 4 }) }),
	})
	.map(({ k, created, before, deleted, revive, stale }) => {
		const write = (group: "name" | "basis", at: number, creates = false): Op => ({
			t: "write",
			group,
			value: `${group[0]}${at}`,
			at,
			creates,
		})
		return Arr.map(
			[
				...(created === undefined ? [] : [write("name", created, true)]),
				write("name", before[0]),
				write("basis", before[1]),
				{ t: "delete" as const, at: deleted },
				write(revive.group, revive.at),
				write(stale.group, stale.at),
			],
			(op) => ({ k, op })
		)
	})

/**
 * One key's life around a delete (T36c): created, both groups written before
 * the delete, a revival by one group after it, stale writes of either group
 * at or below it, on a few keys; in any arrival order, cut into batches. The
 * group not revived must read empty: its default or null, stamp `-infinity`.
 */
const revivalArb = fc
	.array(
		fc.record({
			k: fc.integer({ min: 0, max: KEYS.length - 1 }),
			created: fc.option(fc.integer({ min: 0, max: 3 }), { nil: undefined }),
			before: fc.tuple(fc.integer({ min: 0, max: 3 }), fc.integer({ min: 0, max: 3 })),
			deleted: fc.integer({ min: 3, max: 5 }),
			revive: fc.constantFrom("name" as const, "basis" as const),
			revivedAfter: fc.integer({ min: 1, max: 3 }),
			stale: fc.array(
				fc.record({ group: fc.constantFrom("name" as const, "basis" as const), below: fc.integer({ min: 0, max: 3 }) }),
				{ maxLength: 2 }
			),
		}),
		{ minLength: 1, maxLength: 3 }
	)
	.map((lives) => {
		const write = (group: "name" | "basis", at: number, creates = false): Op => ({
			t: "write",
			group,
			value: `${group[0]}${at}`,
			at,
			creates,
		})
		return Arr.map(
			Arr.flatMap(lives, (l) =>
				Arr.map(
					[
						...(l.created === undefined ? [] : [write("name", l.created, true)]),
						write("name", l.before[0]),
						write("basis", l.before[1]),
						{ t: "delete" as const, at: l.deleted },
						write(l.revive, l.deleted + l.revivedAfter),
						...Arr.map(l.stale, (x) => write(x.group, Math.max(0, l.deleted - x.below))),
					],
					(op) => ({ k: l.k, op })
				)
			),
			({ k, op }, i) => opIntent(KEYS[k]!, op, i)
		)
	})
	.chain((xs) =>
		fc.record({
			arrival: fc.shuffledSubarray([...xs], { minLength: xs.length, maxLength: xs.length }),
			cuts: fc.array(fc.boolean(), { minLength: xs.length, maxLength: xs.length }),
		})
	)
	.map(({ arrival, cuts }) => batchesOf(arrival, cuts))

/**
 * A multiset of intents in an arbitrary arrival order, cut into batches: an
 * update before its row's creation, a delete before the row or after a newer
 * write, an older write after the delete, in one batch or across several.
 */
const caseArb = fc
	.tuple(
		fc.array(fc.record({ k: fc.integer({ min: 0, max: KEYS.length - 1 }), op: opArb }), {
			maxLength: 40,
		}),
		fc.array(aroundDeleteArb, { maxLength: 3 })
	)
	.map(([ops, lives]) =>
		Arr.map([...ops, ...Arr.flatten(lives)], ({ k, op }, i) => opIntent(KEYS[k]!, op, i))
	)
	.chain((xs) =>
		fc.record({
			arrival: fc.shuffledSubarray([...xs], { minLength: xs.length, maxLength: xs.length }),
			cuts: fc.array(fc.boolean(), { minLength: xs.length, maxLength: xs.length }),
		})
	)
	.map(({ arrival, cuts }) => batchesOf(arrival, cuts))

// ============================================================================
// Tables
// ============================================================================

/** `t`: two stamped groups, `basis` with a default, insert-only columns, a touch column. */
const tOptions = { lww: ["name", "basis"], touch: "updated_at" } as const

const counterTable = Declaration.table(
	"c",
	ddl`CREATE TABLE c (id TEXT PRIMARY KEY, n INTEGER NOT NULL DEFAULT 0, m INTEGER NOT NULL DEFAULT 0)`,
	{ deltas: { undo: true } }
)

/** The intent tables with `t` from effect-qb instead of DDL. */
const qbItems = [QbTable.item(QbIntentTable.t, tOptions), counterTable]

const items = [
	Declaration.table(
		"t",
		ddl`CREATE TABLE t (id TEXT PRIMARY KEY, name TEXT, basis TEXT DEFAULT 'none', created_at INTEGER, defined_by TEXT, updated_at TIMESTAMPTZ)`,
		tOptions
	),
	Declaration.table(
		"c",
		ddl`CREATE TABLE c (id TEXT PRIMARY KEY, n INTEGER NOT NULL DEFAULT 0, m INTEGER NOT NULL DEFAULT 0)`,
		{ deltas: { undo: true } }
	),
	Declaration.table(
		"places",
		ddl`CREATE TABLE places (id TEXT PRIMARY KEY, geom GEOMETRY(Point, 4326), tags TEXT[], payload JSONB, seen_at TIMESTAMPTZ)`,
		{ lww: ["row"] }
	),
	Declaration.table(
		"spots",
		ddl`CREATE TABLE spots (id TEXT PRIMARY KEY, geom GEOMETRY(Point, 4326), area GEOGRAPHY(Polygon, 4326))`,
		{ lww: ["row"] }
	),
	Declaration.table(
		"readings",
		ddl`CREATE TABLE readings (id TEXT PRIMARY KEY, lon DOUBLE PRECISION, n BIGINT, label TEXT)`,
		{ lww: ["row"] }
	),
]

const declaredFrom = (xs: ReadonlyArray<Declaration.DeclarationItem>) =>
	Effect.map(Declaration.declare(xs), (d) =>
		HashMap.fromIterable(Arr.map(d.tables, (t) => [t.name, t] as const))
	)

const declared = declaredFrom(items)

const inSchema = <A, E, R>(schema: string, body: Effect.Effect<A, E, R>) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		sql.withTransaction(
			sql.unsafe(`SET LOCAL search_path TO "${schema}", public`).pipe(Effect.andThen(body))
		)
	)

const emitBatch = (
	tables: HashMap.HashMap<string, TableModel>,
	batch: Batch,
	carrier: Emit.Carrier = "auto"
) =>
	Effect.forEach(
		batch,
		(segment) =>
			segment._tag === "Data"
				? Emit.emit(tables, segment.tables, { projector: "emit-test", carrier })
				: Effect.succeed([]),
		{ discard: true }
	)

/** Applies intents one at a time: each its own combined batch, emitted alone. */
const emitSequentially = (
	tables: HashMap.HashMap<string, TableModel>,
	xs: ReadonlyArray<BatchItem>
) => Effect.forEach(xs, (x) => emitBatch(tables, combine([x])), { discard: true })

/**
 * The tables as `ModelTable.rows(…, { log: true, tables })` prints the model:
 * every column of the row view as stored, an unwritten group's included (its
 * stamp `-infinity` reads `-Infinity`). `basis` is never written as `'none'`,
 * so `'none'` is its default, which the model prints as the declared default.
 */
const readModel = (schema: string, tModel?: TableModel) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient
		const ts = yield* sql.unsafe<{
			id: string
			name: string | null
			basis: string | null
			created_at: number
			defined_by: string
			name_at: number
			name_event: string
			basis_at: number
			basis_event: string
			updated_at: number | null
		}>(
			`SELECT id, name, basis, created_at::int AS created_at, defined_by,
				(extract(epoch FROM name_at) * 1000)::float8 AS name_at, name_event,
				(extract(epoch FROM basis_at) * 1000)::float8 AS basis_at, basis_event,
				(extract(epoch FROM updated_at) * 1000)::float8 AS updated_at
			FROM "${schema}".t`
		).withoutTransform
		const basisDefault = ModelTable.emptyValue(tModel ?? (yield* tableT), "basis")
		const cs = yield* sql.unsafe<{ id: string; n: number; m: number }>(
			`SELECT id, n, m FROM "${schema}".c`
		).withoutTransform
		const log = yield* sql.unsafe<{ id: string; event_id: string; applied: boolean }>(
			`SELECT key->>'id' AS id, event_id, (undone_at IS NULL AND delta IS NOT NULL) AS applied FROM "${schema}".c__applied`
		).withoutTransform
		const tRows = Arr.map(ts, (row) => ({
			table: "t",
			key: keyString({ id: row.id }),
			lww: {
				created_at: row.created_at,
				defined_by: row.defined_by,
				name: row.name,
				name_at: row.name_at,
				name_event: row.name_event,
				basis: row.basis === "none" ? basisDefault : row.basis,
				basis_at: row.basis_at,
				basis_event: row.basis_event,
				updated_at: row.updated_at,
			},
			counters: null,
		}))
		const ids = Arr.dedupe([...Arr.map(cs, (r) => r.id), ...Arr.map(log, (r) => r.id)])
		const sorted = (xs: ReadonlyArray<string>) => Arr.sort(xs, Order.String)
		const cRows = Arr.getSomes(
			Arr.map(ids, (id) => {
				const events = (applied: boolean) =>
					sorted(
						Arr.map(
							Arr.filter(log, (l) => l.id === id && l.applied === applied),
							(l) => l.event_id
						)
					)
				const applied = events(true)
				const undone = events(false)
				return applied.length === 0 && undone.length === 0
					? Option.none()
					: Option.some({
							table: "c",
							key: keyString({ id }),
							lww: null,
							// A row without an applied contribution would show here (the model has none).
							counters: Option.getOrNull(
								Option.map(
									Arr.findFirst(cs, (r) => r.id === id),
									(r) => ({ n: r.n, m: r.m })
								)
							),
							applied,
							undone,
						})
			})
		)
		return Arr.sort(
			[...tRows, ...cRows],
			Order.mapInput(
				Order.String,
				(r: { table: string; key: string }) => `${r.table}\u0000${r.key}`
			)
		)
	})

const tableT = Effect.map(declared, (tables) => HashMap.getUnsafe(tables, "t"))

/**
 * The model's rows, `t` read against its declaration (`ModelTable.TableShape`:
 * every group, unwritten ones empty, and the touch column; T36c), with the
 * `t` rows' log fields dropped (only `c` has a log).
 */
const modelRowsOf = (tModel: TableModel, xs: ReadonlyArray<BatchItem>) =>
	Arr.map(
		ModelTable.rows(ModelTable.applyAll(ModelTable.empty, xs), { log: true, tables: { t: tModel } }),
		(r) => (r.table === "t" ? { table: r.table, key: r.key, lww: r.lww, counters: r.counters } : r)
	)

const modelRows = (xs: ReadonlyArray<BatchItem>) =>
	Effect.map(tableT, (tModel) => modelRowsOf(tModel, xs))

/** `t` is stored as `t__rows` under the row view `t` (`Tombstone.ts`); `c`, a counter table, as itself. */
const truncate = (schema: string) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		sql.unsafe(`TRUNCATE "${schema}".t__rows, "${schema}".c, "${schema}".c__applied`)
	)

/** Emits `batches`, each combined, into a truncated schema and reads the tables back. */
const emitAndRead = (
	schema: string,
	tables: HashMap.HashMap<string, TableModel>,
	batches: ReadonlyArray<ReadonlyArray<BatchItem>>
) =>
	Effect.gen(function* () {
		yield* truncate(schema)
		yield* Effect.forEach(batches, (b) => inSchema(schema, emitBatch(tables, combine(b))), {
			discard: true,
		})
		return yield* readModel(schema, HashMap.getUnsafe(tables, "t"))
	})

describePg("emit: Postgres", () => {
	it.effect.each([
		["DDL strings", items],
		["effect-qb plans", qbItems],
	] as const)(
		"the Postgres table equals ModelTable in every arrival order: in batches, one intent at a time, and a replay (%s)",
		([, declaration]) =>
			ProjectorTesting.withScratchSchema("emit", (schema) =>
				Effect.gen(function* () {
					const tables = yield* declaredFrom(declaration)
					const tModel = HashMap.getUnsafe(tables, "t")
					yield* inSchema(schema, install(schema, yield* Declaration.declare(declaration)))
					const cases = fc.sample(caseArb, { numRuns: RUNS, seed: 20261213 })
					yield* Effect.forEach(
						cases,
						(batches) =>
							Effect.gen(function* () {
								const all = Arr.flatten(batches)
								const expected = modelRowsOf(tModel, all)

								// In batches, each combined.
								expect(yield* emitAndRead(schema, tables, batches)).toEqual(expected)

								// Every batch again, in reverse: stamps, tombstones and the log make it a no-op.
								yield* Effect.forEach(
									Arr.reverse(batches),
									(b) => inSchema(schema, emitBatch(tables, combine(b))),
									{ discard: true }
								)
								expect(yield* readModel(schema, tModel)).toEqual(expected)

								// One intent at a time.
								yield* truncate(schema)
								yield* inSchema(schema, emitSequentially(tables, all))
								expect(yield* readModel(schema, tModel)).toEqual(expected)
							}),
						{ discard: true }
					)
				})
			).pipe(Effect.provide(ProjectorTesting.layer)),
		240_000
	)

	it.effect.each([
		["DDL strings", items],
		["effect-qb plans", qbItems],
	] as const)(
		"a delete resets the groups it dominates: a revival by another group does not bring them back, in every arrival order and batching (T36c, %s)",
		([, declaration]) =>
			ProjectorTesting.withScratchSchema("revive", (schema) =>
				Effect.gen(function* () {
					const tables = yield* declaredFrom(declaration)
					const tModel = HashMap.getUnsafe(tables, "t")
					yield* inSchema(schema, install(schema, yield* Declaration.declare(declaration)))
					const cases = fc.sample(revivalArb, { numRuns: RUNS, seed: 20261214 })
					yield* Effect.forEach(
						cases,
						(batches) =>
							Effect.gen(function* () {
								const expected = modelRowsOf(tModel, Arr.flatten(batches))
								expect(yield* emitAndRead(schema, tables, batches)).toEqual(expected)
								yield* truncate(schema)
								yield* inSchema(schema, emitSequentially(tables, Arr.flatten(batches)))
								expect(yield* readModel(schema, tModel)).toEqual(expected)
							}),
						{ discard: true }
					)
				})
			).pipe(Effect.provide(ProjectorTesting.layer)),
		240_000
	)

	it.effect("arrays travel through jsonb_to_recordset, PostGIS as EWKT", () =>
		ProjectorTesting.withScratchSchema("carriers", (schema) =>
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient
				const tables = yield* declared
				yield* inSchema(schema, install(schema, yield* Declaration.declare(items)))
				const at = stampAt(10, "e1")
				const [segment] = combine([
					upsert(
						"places",
						{ id: "p1" },
						{
							geom: "SRID=4326;POINT(31.2357 30.0444)",
							tags: ["a", "b,c", 'quote"d'],
							payload: { nested: [1, 2], s: "x" },
							seen_at: DateTime.makeUnsafe("2026-10-15T10:00:00Z"),
						},
						at,
						{ insert: {} }
					),
					upsert(
						"spots",
						{ id: "s1" },
						{
							geom: "SRID=4326;POINT(31 30)",
							area: "SRID=4326;POLYGON((31 30,31.1 30,31.1 30.1,31 30.1,31 30))",
						},
						at,
						{ insert: {} }
					),
				])
				const rendered = yield* Effect.fromResult(
					Emit.render(tables, segment?._tag === "Data" ? segment.tables : HashMap.empty())
				)
				expect(Arr.map(rendered, (r) => [r.table, r.text.includes("jsonb_to_recordset")])).toEqual([
					["places", true],
					["spots", false],
				])
				yield* inSchema(schema, Emit.execute(rendered, { projector: "emit-test" }))
				const [place] = yield* sql.unsafe<Record<string, unknown>>(
					`SELECT ST_AsEWKT(geom) AS geom, tags, payload, seen_at = '2026-10-15T10:00:00Z'::timestamptz AS seen FROM "${schema}".places`
				).withoutTransform
				expect(place).toEqual({
					geom: "SRID=4326;POINT(31.2357 30.0444)",
					tags: ["a", "b,c", 'quote"d'],
					payload: { nested: [1, 2], s: "x" },
					seen: true,
				})
				const [spot] = yield* sql.unsafe<Record<string, unknown>>(
					`SELECT ST_AsEWKT(geom) AS geom, ST_AsEWKT(area) AS area FROM "${schema}".spots`
				).withoutTransform
				expect(spot).toEqual({
					geom: "SRID=4326;POINT(31 30)",
					area: "SRID=4326;POLYGON((31 30,31.1 30,31.1 30.1,31 30.1,31 30))",
				})
			})
		).pipe(Effect.provide(ProjectorTesting.layer))
	)

	// sql-pg 4.1.1 infers an array parameter's element OID per element
	// (`inferParameter`, PgConnection.ts): 31 is int4, 31.25 float8, 5e9 int8,
	// and an array mixing them failed the whole statement with "Array
	// parameter elements must have the same inferred OID" — the backfill on
	// production data (GPS coordinates, accuracies, speeds), 2026-11-06.
	it.effect("number columns mixing integers, fractions, int8 and nulls travel through unnest", () =>
		ProjectorTesting.withScratchSchema("mixed", (schema) =>
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient
				const tables = yield* declared
				yield* inSchema(schema, install(schema, yield* Declaration.declare(items)))
				const at = stampAt(10, "e1")
				const rows = [
					{ id: "r1", lon: 31, n: 1, label: "a" },
					{ id: "r2", lon: 31.25, n: 5_000_000_000, label: 'quote"d \\ {b,c}' },
					{ id: "r3", lon: null, n: null, label: null },
					{ id: "r4", lon: -0.5, n: 7, label: "NULL" },
				]
				const batch = combine(
					Arr.map(rows, ({ id, ...values }) =>
						upsert("readings", { id }, values, at, { insert: {} })
					)
				)
				yield* inSchema(schema, emitBatch(tables, batch, "unnest"))
				const read = yield* sql.unsafe<Record<string, unknown>>(
					`SELECT id, lon, n::float8 AS n, label FROM "${schema}".readings ORDER BY id`
				).withoutTransform
				expect(read).toEqual(rows)
			})
		).pipe(Effect.provide(ProjectorTesting.layer))
	)

	it.effect("an update without an insert part on a missing row is kept as a hidden shadow row, counted as a miss", () =>
		ProjectorTesting.withScratchSchema("misses", (schema) =>
			Effect.gen(function* () {
				const tables = yield* declared
				yield* inSchema(schema, install(schema, yield* Declaration.declare(items)))
				const batch = combine([
					upsert("t", { id: "a" }, { name: "x" }, stampAt(1, "e1"), {
						group: "name",
						insert: { created_at: 1, defined_by: "u" },
					}),
				])
				yield* inSchema(schema, emitBatch(tables, batch))
				const segment = combine([
					upsert("t", { id: "a" }, { name: "y" }, stampAt(2, "e2"), { group: "name" }),
					upsert("t", { id: "missing" }, { name: "y" }, stampAt(2, "e3"), { group: "name" }),
				])[0]
				const results =
					segment?._tag === "Data"
						? yield* inSchema(schema, Emit.emit(tables, segment.tables, { projector: "emit-test" }))
						: []
				expect(Arr.map(results, (r) => [r.kind, r.rows, r.touched, r.missed])).toEqual([
					["update", 2, 2, 1],
				])
				// The shadow row is stored, and the view hides it.
				const sql = yield* SqlClient.SqlClient
				const stored = yield* sql.unsafe<{ id: string; created: boolean }>(
					`SELECT id, __created_event IS NOT NULL AS created FROM "${schema}".t__rows ORDER BY id`
				).withoutTransform
				expect(stored).toEqual([
					{ id: "a", created: true },
					{ id: "missing", created: false },
				])
				expect(Arr.map(yield* ProjectorTesting.rows(schema, "t"), (r) => r["id"])).toEqual(["a"])
			})
		).pipe(Effect.provide(ProjectorTesting.layer))
	)

	it.live("carriers at N = 1,000: unnest and jsonb_to_recordset (timing, logged)", () =>
		ProjectorTesting.withScratchSchema("bench", (schema) =>
			Effect.gen(function* () {
				const tables = yield* declared
				yield* inSchema(schema, install(schema, yield* Declaration.declare(items)))
				const n = 1000
				const defs = Arr.map(Arr.range(1, n / 2), (i) =>
					upsert("t", { id: `k${i}` }, { name: `n${i}` }, stampAt(1, `d${i}`), {
						group: "name",
						insert: { created_at: i, defined_by: "bench" },
					})
				)
				const renames = Arr.map(Arr.range(1, n / 2), (i) =>
					upsert("t", { id: `k${i}` }, { name: `r${i}` }, stampAt(2, `r${i}`), { group: "name" })
				)
				const batch = combine([...defs, ...renames])
				const time = (carrier: Emit.Carrier) =>
					Effect.gen(function* () {
						const samples = yield* Effect.forEach(Arr.range(1, 3), () =>
							Effect.gen(function* () {
								yield* truncate(schema)
								const start = yield* Clock.currentTimeMillis
								yield* inSchema(schema, emitBatch(tables, batch, carrier))
								return (yield* Clock.currentTimeMillis) - start
							})
						)
						return Arr.sort(samples, Order.Number)[1]!
					})
				const unnest = yield* time("unnest")
				const recordset = yield* time("recordset")
				yield* Effect.logInfo(
					`emit N=${n}: unnest ${unnest} ms, jsonb_to_recordset ${recordset} ms`
				)
				expect(yield* ProjectorTesting.rows(schema, "t")).toHaveLength(n / 2)
			})
		).pipe(Effect.provide(ProjectorTesting.layer))
	)

	it.effect("an upsert older than the delete, in a later batch, does not resurrect the row (B12)", () =>
		ProjectorTesting.withScratchSchema("b12", (schema) =>
			Effect.gen(function* () {
				const tables = yield* declared
				yield* inSchema(schema, install(schema, yield* Declaration.declare(items)))
				const batches = [
					[
						upsert("t", { id: "k" }, { name: "x" }, stampAt(1, "e1"), {
							group: "name",
							insert: { created_at: 1, defined_by: "e1" },
						}),
						del("t", { id: "k" }, stampAt(3, "e3")),
					],
					[
						upsert("t", { id: "k" }, { name: "late" }, stampAt(2, "e2"), {
							group: "name",
							insert: { created_at: 2, defined_by: "e2" },
						}),
					],
				]
				expect(yield* emitAndRead(schema, tables, batches)).toEqual(yield* modelRows(Arr.flatten(batches)))
			})
		).pipe(Effect.provide(ProjectorTesting.layer))
	)

	it.effect("an upsert arriving before its row's creation is kept as a shadow row", () =>
		ProjectorTesting.withScratchSchema("shadow", (schema) =>
			Effect.gen(function* () {
				const tables = yield* declared
				yield* inSchema(schema, install(schema, yield* Declaration.declare(items)))
				const batches = [
					[upsert("t", { id: "k" }, { basis: "early" }, stampAt(2, "e2"), { group: "basis" })],
					defineKey("k"),
				]
				expect(yield* emitAndRead(schema, tables, batches)).toEqual(yield* modelRows(Arr.flatten(batches)))
			})
		).pipe(Effect.provide(ProjectorTesting.layer))
	)
})
