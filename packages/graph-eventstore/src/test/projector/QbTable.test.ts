/**
 * effect-qb projector tables (QL06), without a database: the model read from
 * a `Table.make` equals the model parsed from the same table's DDL string;
 * the emitter renders an effect-qb table's tombstoned upserts and deletes as
 * effect-qb plans (one array parameter per `unnest` column, typed by the
 * carrier), and keeps the string renderer for what that module does not
 * render; what the effect-qb path cannot read is a `NOT_A_CREATE` problem;
 * the same declaration renders its DDL and an LWW upsert for SQLite, which
 * run on SQLite. The Postgres run is `QbTable.pg.test.ts` in
 * graph-eventstore-postgres.
 */
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, HashMap, Result } from "effect"
import * as Arr from "effect/Array"
import { Column, Index, Query, Table } from "effect-qb"
import { DatabaseSync } from "node:sqlite"

import { PARAMETER_TYPE_ID } from "../../projector/Carriers.js"
import { combine } from "../../projector/Combine.js"
import type { BatchItem } from "../../projector/Combine.js"
import * as Declaration from "../../projector/Declaration.js"
import type { ProjectorDeclaration, TableModel } from "../../projector/Declaration.js"
import * as Emit from "../../projector/Emit.js"
import { del, upsert } from "../../projector/Intent.js"
import type { Stamp } from "../../projector/Intent.js"
import * as QbSqlite from "../../projector/qb/QbSqlite.js"
import * as QbTable from "../../projector/qb/QbTable.js"
import * as Tombstone from "../../projector/Tombstone.js"
import * as Family from "./QbFamily.js"

const at = (seconds: number, event: string): Stamp => ({
	at: DateTime.makeUnsafe(seconds * 1000),
	event,
})

const stringItems = [
	Declaration.table("things", Family.thingsDdl, Family.thingsOptions),
	Declaration.table("renames", Family.renamesDdl, Family.renamesOptions),
	Declaration.table("seen", Family.seenDdl),
	Declaration.index(Family.noteIndexDdl),
]

const qbItems = [
	QbTable.item(Family.things, Family.thingsQbOptions),
	QbTable.item(Family.renames, Family.renamesOptions),
	QbTable.item(Family.seen),
]

/** A model without what differs by construction: the statement texts and the source. */
const comparable = (declaration: ProjectorDeclaration) => ({
	tables: Arr.map(declaration.tables, ({ text: _t, storedText: _s, source: _o, ...rest }) => rest),
	indexes: Arr.map(declaration.indexes, ({ text: _t, storedText: _s, source: _o, ...rest }) => rest),
	views: declaration.views,
	enums: declaration.enums,
	problems: declaration.problems,
})

const byName = (declaration: ProjectorDeclaration) =>
	HashMap.fromIterable(Arr.map(declaration.tables, (t) => [t.name, t] as const))

const render = (tables: HashMap.HashMap<string, TableModel>, items: ReadonlyArray<BatchItem>) => {
	const [segment] = combine(items)
	return Emit.render(tables, segment?._tag === "Data" ? segment.tables : HashMap.empty())
}

const batch: ReadonlyArray<BatchItem> = [
	upsert("things", { id: "t1" }, { name: "One" }, at(1, "e1"), {
		group: "name",
		insert: { created_at: at(1, "e1").at },
	}),
	upsert("things", { id: "t1" }, { size: 3 }, at(1, "e1"), { group: "size" }),
	upsert("things", { id: "t2" }, { size: 4 }, at(2, "e2"), { group: "size" }),
	upsert("renames", { thing_id: "t1" }, { latest: "Uno" }, at(3, "e3"), {
		group: "rename",
		insert: {},
	}),
	del("things", { id: "t3" }, at(4, "e4")),
]

describe("effect-qb projector tables: the model", () => {
	it.effect("a Table.make declares the model its DDL string declares", () =>
		Effect.gen(function* () {
			const fromStrings = yield* Declaration.declare(stringItems)
			const fromQb = yield* Declaration.declare(qbItems)
			expect(comparable(fromQb)).toEqual(comparable(fromStrings))
			expect(Arr.map(fromQb.tables, (t) => t.source)).toEqual(["effect-qb", "effect-qb", "effect-qb"])
			// The statements are effect-qb's: the table, the stored table, the index on each.
			const things = fromQb.tables[0]!
			expect(things.text).toBe(
				`create table "things" ("id" text not null, "name" text not null, "size" int default 0 not null, "note" text, "created_at" timestamptz not null, "updated_at" timestamptz not null, primary key ("id"))`
			)
			const physical = yield* Tombstone.physical(fromQb)
			expect(Arr.map(physical.tables, (t) => t.text)[0]).toBe(
				`create table "things__rows" ("id" text not null, "name" text, "size" int default 0, "note" text, "created_at" timestamptz, "updated_at" timestamptz, primary key ("id"))`
			)
			expect(Arr.map(physical.indexes, (i) => [i.table, i.text])).toEqual([
				["things__rows", `create index "idx_things_note" on "things__rows" ("note")`],
			])
			// Its physical shape (stored tables, row views) matches the string declaration's.
			const stringPhysical = yield* Tombstone.physical(fromStrings)
			expect(comparable(physical).tables).toEqual(comparable(stringPhysical).tables)
			expect(physical.views).toEqual(stringPhysical.views)
		})
	)

	it.effect("what the effect-qb path cannot read is a NOT_A_CREATE problem naming the string form", () =>
		Effect.gen(function* () {
			const elsewhere = Table.make(
				"elsewhere",
				{ id: Column.text().pipe(Column.primaryKey) },
				"other_schema"
			)
			const expression = Table.make("ranked", {
				id: Column.text().pipe(Column.primaryKey),
				rank: Column.int(),
			}).pipe(Index.make((t) => t.rank).pipe(Index.named("idx_rank_desc")))
			const declaration = yield* Declaration.declare([
				QbTable.item(elsewhere),
				QbTable.item(
					(expression as unknown as { readonly pipe: (f: unknown) => QbTable.AnyTable }).pipe(
						Table.option({
							kind: "index",
							name: "idx_rank_partial",
							columns: ["rank"],
							predicate: Query.gt(Query.column("rank", Column.int() as never) as never, 0 as never),
						} as never)
					)
				),
				QbTable.item(Family.seen, {
					indexes: [{ name: "idx_seen_nope", columns: ["nope" as "id"] }],
				}),
			])
			expect(Arr.map(declaration.problems, (p) => [p.kind, p.declaration])).toEqual([
				["NOT_A_CREATE", "elsewhere"],
				["NOT_A_CREATE", "idx_rank_partial"],
				["NOT_A_CREATE", "idx_seen_nope"],
			])
			expect(Arr.map(declaration.indexes, (i) => i.name)).toEqual(["idx_rank_desc"])
			expect(declaration.problems[0]?.detail).toMatch(/DDL-string form/)
		})
	)
})

describe("effect-qb projector tables: the statements", () => {
	it.effect("tombstoned upserts and deletes are effect-qb plans, one typed array per column", () =>
		Effect.gen(function* () {
			const fromQb = byName(yield* Declaration.declare(qbItems))
			const fromStrings = byName(yield* Declaration.declare(stringItems))
			const qb = yield* Effect.fromResult(render(fromQb, batch))
			const strings = yield* Effect.fromResult(render(fromStrings, batch))
			// The same statements, in the same order, of the same kinds and sizes (the
			// plan carries the constant columns as arrays too, so it has more parameters).
			const shape = (rs: ReadonlyArray<Emit.Rendered>) => Arr.map(rs, (r) => [r.table, r.kind, r.rows])
			expect(shape(qb)).toEqual(shape(strings))
			for (const r of qb) {
				expect(r.text).toMatch(
					/^WITH [wd] AS \(insert into "(things|renames)__rows" \(.*\) select \* from unnest\(cast\(\$1 as /
				)
				expect(r.text).toContain(" on conflict (")
			}
			for (const r of strings) expect(r.text).not.toContain("select * from unnest(cast(")
			// The carrier binds the arrays (typed `text[]`, `integer[]`, `timestamptz[]`),
			// one per `$n` the plan rendered.
			const things = qb.find((r) => r.table === "things" && r.kind === "upsert")!
			const typed = Arr.filter(
				things.params,
				(p) => typeof p === "object" && p !== null && PARAMETER_TYPE_ID in p
			)
			expect(typed.length).toBeGreaterThan(0)
			expect(things.params.length).toBe((things.text.match(/\$\d+/g) ?? []).length)
		})
	)

	it.effect("a table the module does not render keeps the string renderer (the recordset carrier)", () =>
		Effect.gen(function* () {
			const fromQb = byName(yield* Declaration.declare(qbItems))
			const [segment] = combine(batch)
			const rendered = yield* Effect.fromResult(
				Emit.render(fromQb, segment?._tag === "Data" ? segment.tables : HashMap.empty(), {
					carrier: "recordset",
				})
			)
			for (const r of rendered) expect(r.text).toContain("jsonb_to_recordset")
		})
	)

	it.effect("an unknown column is still the emitter's EmitError", () =>
		Effect.gen(function* () {
			const fromQb = byName(yield* Declaration.declare(qbItems))
			const rendered = render(fromQb, [
				upsert("things", { id: "t1" }, { colour: "red" }, at(1, "e1"), { group: "name" }),
			])
			expect(Result.isFailure(rendered)).toBe(true)
		})
	)
})

describe("effect-qb projector tables: SQLite", () => {
	it.effect("the declaration renders its DDL and an LWW upsert for SQLite, which run there", () =>
		Effect.gen(function* () {
			const fromQb = yield* Declaration.declare(qbItems)
			const model = fromQb.tables[0]!
			const ddl = QbSqlite.createTable(Family.things, model)
			expect(ddl).toBe(
				`create table "things" ("id" text not null, "name" text not null, "size" int default 0 not null, "note" text, "created_at" timestamptz not null, "updated_at" timestamptz not null, "name_at" timestamptz not null, "name_event" text not null, "size_at" timestamptz not null, "size_event" text not null, primary key ("id"))`
			)
			const db = new DatabaseSync(":memory:")
			db.exec(ddl)
			const write = (rows: readonly [QbSqlite.LwwRow, ...ReadonlyArray<QbSqlite.LwwRow>]) => {
				const statement = QbSqlite.upsert(Family.things, model, "name", rows)
				db.prepare(statement.sql).run(...(statement.params as Array<string | number | null>))
				return statement
			}
			const created = at(1, "e1").at
			const insertOnly = {
				created_at: created,
				updated_at: created,
				size_at: created,
				size_event: "e1",
			}
			const first = write([
				{ key: { id: "a" }, set: { name: "A2" }, insert: insertOnly, stamp: at(20, "e2") },
				{ key: { id: "b" }, set: { name: "B1" }, insert: insertOnly, stamp: at(1, "e1") },
			])
			expect(first.sql).toMatch(
				/^insert into "things" \(.*\) values \(.*\), \(.*\) on conflict \("id"\) do update set .* where \(excluded\."name_at", excluded\."name_event"\) > \("things"\."name_at", "things"\."name_event"\)$/
			)
			// An older stamp loses, a newer one wins, an equal time breaks on the event id by bytes.
			write([{ key: { id: "a" }, set: { name: "A-old" }, insert: insertOnly, stamp: at(10, "e9") }])
			write([{ key: { id: "b" }, set: { name: "B2" }, insert: insertOnly, stamp: at(5, "e5") }])
			write([{ key: { id: "a" }, set: { name: "A3" }, insert: insertOnly, stamp: at(20, "e3") }])
			write([{ key: { id: "a" }, set: { name: "A-lower" }, insert: insertOnly, stamp: at(20, "E9") }])
			const rows = db
				.prepare(`SELECT id, name, size, name_event FROM things ORDER BY id`)
				.all() as ReadonlyArray<Record<string, unknown>>
			expect(rows).toEqual([
				{ id: "a", name: "A3", size: 0, name_event: "e3" },
				{ id: "b", name: "B2", size: 0, name_event: "e5" },
			])
			db.close()
		})
	)
})
