/**
 * QL06 against Postgres: one projector family declared with DDL strings and
 * with effect-qb's `Table.make` (`QbFamily.ts`) runs over one history and
 * gives the same rows, in the stored tables (tombstones and stamps included)
 * and in the row views, from the same catalog. The effect-qb projector's
 * upserts and deletes are effect-qb plans (`qb/QbStatements.ts`). Runs with
 * `GES_PG_URL` set.
 */
import { expect, it } from "@effect/vitest"
import { SqlClient } from "effect/sql"
import { Effect } from "effect"
import * as Arr from "effect/Array"

import { describePg } from "../postgresFixtures.js"
import * as Diff from "../../../../graph-eventstore/src/projector/Diff.js"
import * as Setup from "../../../../graph-eventstore/src/projector/Setup.js"
import * as ProjectorTesting from "../../../../graph-eventstore/src/projector/testing.js"
import * as Family from "../../../../graph-eventstore/src/test/projector/QbFamily.js"

/** Columns, types, nullability and defaults of a schema's relations, as the catalog has them. */
const catalog = (schema: string) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		sql<{ relation: string; kind: string; columns: unknown }>`
			SELECT c.relname AS relation, c.relkind::text AS kind,
			       (SELECT jsonb_agg(jsonb_build_array(a.attname, format_type(a.atttypid, a.atttypmod),
			                                           a.attnotnull, pg_get_expr(d.adbin, d.adrelid),
			                                           col_description(c.oid, a.attnum))
			                         ORDER BY a.attnum)
			        FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
			        WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) AS columns
			FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
			WHERE n.nspname = ${schema} AND c.relkind IN ('r', 'v', 'i')
			  AND c.relname NOT LIKE 'projection%'
			ORDER BY c.relname COLLATE "C"
		`.withoutTransform
	)

/** Index definitions with the schema taken out. */
const indexes = (schema: string) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		Effect.map(
			sql<{ def: string }>`
				SELECT pg_get_indexdef(i.indexrelid) AS def FROM pg_index i
				JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_namespace n ON n.oid = c.relnamespace
				WHERE n.nspname = ${schema} AND c.relname NOT LIKE 'projection%'
				ORDER BY c.relname COLLATE "C"
			`.withoutTransform,
			Arr.map((r) => r.def.replaceAll(`${schema}.`, ""))
		)
	)

const TABLES = ["things__rows", "things", "renames__rows", "renames", "seen__rows", "seen"]

describePg("effect-qb projector tables (QL06)", () => {
	it.live.each([
		["one batch", 1000],
		["one event per batch", 1],
	] as const)(
		"one family from DDL strings and from Table.make: the same catalog, the same rows (%s)",
		([, batchSize]) =>
			Effect.scoped(
				Effect.gen(function* () {
					const store = yield* ProjectorTesting.memoryStore(Family.registry)
					const [a, b, c] = yield* Effect.provide(Family.history, store)
					yield* ProjectorTesting.withBuilt(Family.stringProjector(batchSize), store, (s) =>
						ProjectorTesting.withBuilt(Family.qbProjector(batchSize), store, (q) =>
							Effect.gen(function* () {
								yield* s.run
								yield* q.run

								// The same catalog: relations, columns, types, NOT NULL, defaults,
								// comments, indexes.
								expect(yield* catalog(q.schema)).toEqual(yield* catalog(s.schema))
								expect(yield* indexes(q.schema)).toEqual(yield* indexes(s.schema))
								// The effect-qb declaration diffs to nothing against the catalog the
								// string declaration made, and its own setup left no drift.
								const qbDeclaration = yield* q.projector.declaration
								for (const schema of [s.schema, q.schema]) {
									const plan = yield* Setup.dryRun({
										schema,
										projectorId: "family_qb",
										declaration: qbDeclaration,
										smartTags: q.projector.spec.smartTags,
									})
									expect(Diff.describe(plan)).toEqual([])
								}

								// The same rows, stored and visible.
								const diffs = yield* ProjectorTesting.diffSchemas(s.schema, q.schema, TABLES)
								expect(
									Arr.map(diffs, (d) => [d.table, d.onlyInA, d.onlyInB, d.samplesA, d.samplesB])
								).toEqual(Arr.map(TABLES, (t) => [t, 0, 0, [], []]))

								// And the rows are the history's answer, not two equal mistakes: b's
								// rename at 45 revives it after its removal at 30. (Its size group,
								// stamped 2, is reset by the tombstone; the reset keeps the value, so
								// the size shown depends on arrival order in both emitters: T36b's
								// behaviour, not compared here.)
								const byId = <A extends ReadonlyArray<unknown>>(rows: ReadonlyArray<A>) =>
									Arr.sort(rows, (x, y) => (String(x[0]) < String(y[0]) ? -1 : 1))
								const visible = yield* q.rows("things", { orderBy: ["id"] })
								expect(Arr.map(visible, (r) => [r["id"], r["name"]])).toEqual(
									byId([
										[a, "a-late"],
										[b, "b-revived"],
									])
								)
								const stored = yield* q.rows("things__rows", { orderBy: ["id"] })
								expect(Arr.map(stored, (r) => [r["id"], r["__deleted_event"] !== null])).toEqual(
									byId([
										[a, false],
										[b, true],
										[c, true],
									])
								)
								expect(Arr.map(yield* q.rows("seen", { orderBy: ["id"] }), (r) => r["id"])).toEqual(
									[a]
								)
							})
						)
					)
				})
			).pipe(Effect.provide(ProjectorTesting.layer)),
		60_000
	)
})
