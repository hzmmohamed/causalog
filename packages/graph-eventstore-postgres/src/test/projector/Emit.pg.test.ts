/**
 * The emitter against Postgres (projector runtime plan P0.4), through the SQL
 * harness (P0.6): the Postgres table equals `ModelTable` (T36a) on histories
 * that keep the creating-event rule and delete causally, idempotence of a
 * replayed batch, the array and PostGIS carriers. Runs with `GES_PG_URL` set.
 *
 * Outside that domain the emitter differs from the algebra until T36b stores
 * tombstones and shadow rows: the `it.effect.fails` cases below pin where.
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
import * as ProjectorTesting from "../../../../graph-eventstore/src/projector/testing.js"

const RUNS = 100

// ============================================================================
// Intents: histories the emitter can store today (until T36b)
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
	  }
	| { readonly t: "delete" }
	| { readonly t: "delta"; readonly ev: number }
	| { readonly t: "undo"; readonly ev: number }

const opArb: fc.Arbitrary<Op> = fc.oneof(
	{
		weight: 4,
		arbitrary: fc.record({
			t: fc.constant("write" as const),
			group: fc.constantFrom("name" as const, "basis" as const),
			value: fc.constantFrom("a", "b", "c"),
			at: fc.integer({ min: 1, max: 4 }),
		}),
	},
	{ weight: 1, arbitrary: fc.constant({ t: "delete" as const }) },
	{
		weight: 3,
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

const opIntents = (k: string, op: Op, i: number): ReadonlyArray<BatchItem> =>
	pipe(
		Match.value(op),
		Match.discriminatorsExhaustive("t")({
			write: (w): ReadonlyArray<BatchItem> => [
				upsert("t", { id: k }, { [w.group]: w.value }, stampAt(w.at, `r${i}`), { group: w.group }),
			],
			// Stamped after every write: the delete is the key's last write (causal).
			delete: (): ReadonlyArray<BatchItem> => [del("t", { id: k }, stampAt(5, `x${i}`))],
			delta: (d): ReadonlyArray<BatchItem> => [delta("c", { id: k }, vectorOf(d.ev, k), `p${d.ev}`)],
			undo: (u): ReadonlyArray<BatchItem> => [undo("c", { id: k }, `p${u.ev}`)],
		})
	)

/**
 * A history in arrival order that keeps the creating-event rule (a key's
 * creating event, when it has one, arrives before every other intent on the
 * key) and deletes causally (stamped after every write of the key). Writes
 * older than a delete still arrive after it, in the same batch or a later
 * one. A key never created only gets shadow writes, which both hide.
 */
const historyArb: fc.Arbitrary<ReadonlyArray<BatchItem>> = fc
	.record({
		defined: fc.array(fc.boolean(), { minLength: KEYS.length, maxLength: KEYS.length }),
		ops: fc.array(fc.record({ k: fc.integer({ min: 0, max: KEYS.length - 1 }), op: opArb }), {
			maxLength: 60,
		}),
	})
	.map(({ defined, ops }) => {
		const seen = new Set<number>()
		const out = Arr.flatMap(ops, ({ k, op }, i) => {
			const first = !seen.has(k)
			seen.add(k)
			return [
				...(first && defined[k] === true ? defineKey(KEYS[k]!) : []),
				...opIntents(KEYS[k]!, op, i),
			]
		})
		const unseen = Arr.flatMap(KEYS, (key, k) => (!seen.has(k) && defined[k] === true ? defineKey(key) : []))
		return [...out, ...unseen]
	})

const caseArb = fc
	.tuple(historyArb, fc.nat())
	.map(([history, n]) => {
		const [prefix, batch] = Arr.splitAt(history, history.length === 0 ? 0 : n % (history.length + 1))
		return { prefix, batch }
	})

// ============================================================================
// Tables
// ============================================================================

const items = [
	Declaration.table(
		"t",
		ddl`CREATE TABLE t (id TEXT PRIMARY KEY, name TEXT, basis TEXT, created_at BIGINT, defined_by TEXT)`,
		{ lww: ["name", "basis"] }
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

const declared = Effect.map(Declaration.declare(items), (d) =>
	HashMap.fromIterable(Arr.map(d.tables, (t) => [t.name, t] as const))
)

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

/** The tables as `ModelTable.rows(…, { log: true })` prints the model. */
const readModel = (schema: string) =>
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
		}>(
			`SELECT id, name, basis, created_at::int AS created_at, defined_by,
				(extract(epoch FROM name_at) * 1000)::float8 AS name_at, name_event,
				(extract(epoch FROM basis_at) * 1000)::float8 AS basis_at, basis_event
			FROM "${schema}".t`
		).withoutTransform
		const cs = yield* sql.unsafe<{ id: string; n: number; m: number }>(
			`SELECT id, n, m FROM "${schema}".c`
		).withoutTransform
		const log = yield* sql.unsafe<{ id: string; event_id: string; applied: boolean }>(
			`SELECT key->>'id' AS id, event_id, (undone_at IS NULL AND delta IS NOT NULL) AS applied FROM "${schema}".c__applied`
		).withoutTransform
		const group = (row: (typeof ts)[number], g: "name" | "basis") =>
			row[`${g}_event`] === ""
				? {}
				: { [g]: row[g], [`${g}_at`]: row[`${g}_at`], [`${g}_event`]: row[`${g}_event`] }
		const tRows = Arr.map(ts, (row) => ({
			table: "t",
			key: keyString({ id: row.id }),
			lww: {
				created_at: row.created_at,
				defined_by: row.defined_by,
				...group(row, "name"),
				...group(row, "basis"),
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

/** The model's rows, with the `t` rows' log fields dropped (only `c` has a log). */
const modelRows = (xs: ReadonlyArray<BatchItem>) =>
	Arr.map(ModelTable.rows(ModelTable.applyAll(ModelTable.empty, xs), { log: true }), (r) =>
		r.table === "t" ? { table: r.table, key: r.key, lww: r.lww, counters: r.counters } : r
	)

const truncate = (schema: string) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		sql.unsafe(`TRUNCATE "${schema}".t, "${schema}".c, "${schema}".c__applied`)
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
		return yield* readModel(schema)
	})

describePg("emit: Postgres", () => {
	it.effect(
		"the Postgres table equals ModelTable: one batch, one intent at a time, and a replay",
		() =>
			ProjectorTesting.withScratchSchema("emit", (schema) =>
				Effect.gen(function* () {
					const tables = yield* declared
					yield* inSchema(schema, install(schema, yield* Declaration.declare(items)))
					const cases = fc.sample(caseArb, { numRuns: RUNS, seed: 20261015 })
					yield* Effect.forEach(
						cases,
						({ prefix, batch }) =>
							Effect.gen(function* () {
								const expected = modelRows([...prefix, ...batch])

								yield* truncate(schema)
								yield* inSchema(schema, emitSequentially(tables, prefix))
								yield* inSchema(schema, emitBatch(tables, combine(batch)))
								expect(yield* readModel(schema)).toEqual(expected)

								// The same batch again: stamps, causal deletes and the log make it a no-op.
								yield* inSchema(schema, emitBatch(tables, combine(batch)))
								expect(yield* readModel(schema)).toEqual(expected)

								// One intent at a time.
								yield* truncate(schema)
								yield* inSchema(schema, emitSequentially(tables, [...prefix, ...batch]))
								expect(yield* readModel(schema)).toEqual(expected)
							}),
						{ discard: true }
					)
				})
			).pipe(Effect.provide(ProjectorTesting.layer)),
		120_000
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

	it.effect("an update without an insert part on a missing row counts as an upsert miss", () =>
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
					["update", 2, 1, 1],
				])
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

	// TODO(T36b): the emitter deletes causally; a stored tombstone column
	// (waiting on DR-30) makes these pass, and then they lose `.fails`.
	it.effect.fails("T36b: an upsert older than the delete, in a later batch, does not resurrect the row (B12)", () =>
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
				expect(yield* emitAndRead(schema, tables, batches)).toEqual(modelRows(Arr.flatten(batches)))
			})
		).pipe(Effect.provide(ProjectorTesting.layer))
	)

	it.effect.fails("T36b: an upsert arriving before its row's creation is kept as a shadow row", () =>
		ProjectorTesting.withScratchSchema("shadow", (schema) =>
			Effect.gen(function* () {
				const tables = yield* declared
				yield* inSchema(schema, install(schema, yield* Declaration.declare(items)))
				const batches = [
					[upsert("t", { id: "k" }, { basis: "early" }, stampAt(2, "e2"), { group: "basis" })],
					defineKey("k"),
				]
				expect(yield* emitAndRead(schema, tables, batches)).toEqual(modelRows(Arr.flatten(batches)))
			})
		).pipe(Effect.provide(ProjectorTesting.layer))
	)
})
