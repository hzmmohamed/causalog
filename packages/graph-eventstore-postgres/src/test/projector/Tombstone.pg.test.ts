/**
 * The tombstone migration (T36b, DR-30) against Postgres: a declared table
 * created before T36b, holding data, is brought to the stored shape (the
 * table renamed to `<t>__rows` under the row view `<t>`, the hidden columns
 * added, `NOT NULL` relaxed, comments moved to the view, the declared view
 * reading it rebuilt), and running the migration again changes nothing.
 * Runs with `GES_PG_URL` set.
 */
import { expect, it } from "@effect/vitest"
import { SqlClient } from "effect/sql"
import { DateTime, Effect, HashMap, Option } from "effect"
import * as Arr from "effect/Array"

import { describePg } from "../postgresFixtures.js"
import { readSetupRecord } from "../../../../graph-eventstore/src/ProjectorSetup.js"
import { combine } from "../../../../graph-eventstore/src/projector/Combine.js"
import type { BatchItem } from "../../../../graph-eventstore/src/projector/Combine.js"
import { ddl } from "../../../../graph-eventstore/src/projector/Ddl.js"
import * as Declaration from "../../../../graph-eventstore/src/projector/Declaration.js"
import * as Emit from "../../../../graph-eventstore/src/projector/Emit.js"
import { del, upsert } from "../../../../graph-eventstore/src/projector/Intent.js"
import * as SmartTags from "../../../../graph-eventstore/src/projector/postgraphile/SmartTags.js"
import * as Setup from "../../../../graph-eventstore/src/projector/Setup.js"
import * as ProjectorTesting from "../../../../graph-eventstore/src/projector/testing.js"

const items = [
	Declaration.table(
		"things",
		ddl`CREATE TABLE things (id TEXT PRIMARY KEY, name TEXT NOT NULL, note TEXT)`,
		{ lww: ["name"], comment: "Things.", columns: { note: "A note." } }
	),
	Declaration.index(ddl`CREATE INDEX idx_things_note ON things (note)`),
	Declaration.view("thing_names", ddl`CREATE VIEW thing_names AS SELECT id, name FROM things`),
]

/** What the setup created for `items` before T36b: the table under its own name. */
const before = [
	`CREATE TABLE things (id TEXT PRIMARY KEY, name TEXT NOT NULL, note TEXT)`,
	`ALTER TABLE things ADD COLUMN name_at timestamptz NOT NULL`,
	`ALTER TABLE things ADD COLUMN name_event text NOT NULL`,
	`CREATE INDEX idx_things_note ON things (note)`,
	`CREATE VIEW thing_names AS SELECT id, name FROM things`,
	`COMMENT ON TABLE things IS 'Things.'`,
	`COMMENT ON COLUMN things.note IS 'A note.'`,
	`INSERT INTO things VALUES
		('a', 'Ann', 'first', '2026-12-01T10:00:00Z', 'e1'),
		('b', 'Bob', NULL, '2026-12-01T11:00:00Z', 'e2')`,
]

const inSchema = <A, E, R>(schema: string, body: Effect.Effect<A, E, R>) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		sql.withTransaction(
			sql.unsafe(`SET LOCAL search_path TO "${schema}", public`).pipe(Effect.andThen(body))
		)
	)

const relkinds = (schema: string) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		sql.unsafe<{ name: string; kind: string }>(
			`SELECT c.relname AS name, c.relkind::text AS kind FROM pg_class c
			 JOIN pg_namespace n ON n.oid = c.relnamespace
			 WHERE n.nspname = $1 AND c.relkind IN ('r', 'v', 'i') AND c.relname NOT LIKE 'projection%'
			 ORDER BY c.relname COLLATE "C"`,
			[schema]
		).withoutTransform
	)

const stored = (schema: string) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		sql.unsafe<Record<string, unknown>>(
			`SELECT to_jsonb(r) AS row FROM "${schema}".things__rows r ORDER BY id`
		).withoutTransform
	)

const visible = (schema: string, relation: string) =>
	Effect.map(
		Effect.flatMap(SqlClient.SqlClient, (sql) =>
			sql.unsafe<{ id: string; name: string }>(
				`SELECT id, name FROM "${schema}"."${relation}" ORDER BY id`
			).withoutTransform
		),
		Arr.map((r) => `${r.id}:${r.name}`)
	)

const at = (iso: string, event: string) => ({ at: DateTime.makeUnsafe(iso), event })

describePg("tombstones: the migration", () => {
	it.effect(
		"a table from before T36b, with data, is renamed under its row view; a second run changes nothing",
		() =>
			ProjectorTesting.withScratchSchema("tombmig", (schema) =>
				Effect.gen(function* () {
					const sql = yield* SqlClient.SqlClient
					const declaration = yield* Declaration.declare(items)
					yield* inSchema(
						schema,
						Effect.forEach(before, (s) => sql.unsafe(s), { discard: true })
					)

					const spec: Setup.SetupSpec = {
						schema,
						projectorId: "things",
						declaration,
						version: 1,
						escapes: [],
						migrations: [],
						// The PostGraphile layer, with no tags of its own: the row view's keys and
						// NOT NULL, and the stored table's @omit.
						smartTags: SmartTags.empty,
					}
					const first = yield* Setup.runSetup(spec)
					expect(first.ran).toBe(true)
					expect(first.replay).toBe(false)
					const record = Option.getOrThrow(yield* readSetupRecord(schema, "things"))
					expect((record.details as { layout: unknown }).layout).toEqual({
						version: 2,
						changed: [{ id: 2, name: "tombstones", changed: ["things → things__rows"] }],
					})

					// The table is stored under its row view, which shows every existing row.
					expect(yield* relkinds(schema)).toEqual([
						{ name: "idx_things_note", kind: "i" },
						{ name: "thing_names", kind: "v" },
						{ name: "things", kind: "v" },
						{ name: "things__rows", kind: "r" },
						{ name: "things_pkey", kind: "i" },
					])
					expect(yield* visible(schema, "things")).toEqual(["a:Ann", "b:Bob"])
					// The declared view was rebuilt on the row view (it named the renamed table).
					expect(yield* visible(schema, "thing_names")).toEqual(["a:Ann", "b:Bob"])
					const [viewDef] = yield* sql.unsafe<{ def: string }>(
						`SELECT pg_get_viewdef(format('%I.thing_names', $1::text)::regclass) AS def`,
						[schema]
					).withoutTransform
					expect(viewDef?.def).toContain(`FROM ${schema}.things`)
					expect(viewDef?.def).not.toContain("things__rows")
					// Comments moved to the view; the stored table is omitted.
					const [comments] = yield* sql.unsafe<{ view: string; note: string; name: string; table: string }>(
						`SELECT obj_description(format('%I.things', $1::text)::regclass) AS view,
						        col_description(format('%I.things', $1::text)::regclass, 3) AS note,
						        col_description(format('%I.things', $1::text)::regclass, 2) AS name,
						        obj_description(format('%I.things__rows', $1::text)::regclass) AS table`,
						[schema]
					).withoutTransform
					expect(comments).toEqual({
						view: "@primaryKey id\nThings.",
						note: "A note.",
						name: "@notNull",
						table:
							"@omit\nStored rows of things, deleted and shadow rows included: read the view things",
					})
					// Existing rows are created (the default stamp) and not deleted; NOT NULL is relaxed.
					const rows = yield* stored(schema)
					expect(
						Arr.map(rows, (r) => {
							const row = r["row"] as Record<string, unknown>
							return [row["id"], row["__created_at"], row["__created_event"], row["__deleted"]]
						})
					).toEqual([
						["a", "-infinity", "", null],
						["b", "-infinity", "", null],
					])
					const [nullable] = yield* sql.unsafe<{ n: number }>(
						`SELECT count(*)::int AS n FROM information_schema.columns
						 WHERE table_schema = $1 AND table_name = 'things__rows' AND is_nullable = 'NO'`,
						[schema]
					).withoutTransform
					expect(nullable?.n).toBe(1)

					// Again: no layout change, an empty plan, the same stored rows.
					const again = yield* inSchema(
						schema,
						Effect.gen(function* () {
							const layout = yield* Setup.migrateLayout(schema, declaration)
							const plan = yield* Setup.install(schema, declaration, "things", SmartTags.empty)
							return { layout, plan }
						})
					)
					expect(Arr.flatMap(again.layout, (l) => l.changed)).toEqual([])
					expect(again.plan.steps).toEqual([])
					expect(yield* stored(schema)).toEqual(rows)

					// The emitter writes the migrated table: a delete hides a row, an older
					// write arriving after it does not bring it back, a newer one does.
					const tables = HashMap.fromIterable(
						Arr.map(declaration.tables, (t) => [t.name, t] as const)
					)
					const emit = (xs: ReadonlyArray<BatchItem>) =>
						inSchema(
							schema,
							Effect.forEach(
								combine(xs),
								(s) =>
									s._tag === "Data"
										? Emit.emit(tables, s.tables, { projector: "things" })
										: Effect.succeed([]),
								{ discard: true }
							)
						)
					yield* emit([del("things", { id: "a" }, at("2026-12-02T00:00:00Z", "x1"))])
					expect(yield* visible(schema, "things")).toEqual(["b:Bob"])
					yield* emit([
						upsert("things", { id: "a" }, { name: "Old" }, at("2026-12-01T12:00:00Z", "e3"), {
							group: "name",
						}),
					])
					expect(yield* visible(schema, "things")).toEqual(["b:Bob"])
					yield* emit([
						upsert("things", { id: "a" }, { name: "Back" }, at("2026-12-03T00:00:00Z", "e4"), {
							group: "name",
						}),
					])
					expect(yield* visible(schema, "thing_names")).toEqual(["a:Back", "b:Bob"])
				})
			).pipe(Effect.provide(ProjectorTesting.layer)),
		60_000
	)
})
