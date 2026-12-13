/**
 * The catalog diff against a fake catalog (projector runtime plan P0.7): one
 * case per row of F§4.4. The fake catalog is the declaration as applied
 * (`applied`), then changed the way each case needs.
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect, HashMap, Option } from "effect"
import * as Arr from "effect/Array"

import type {
	CatalogModel,
	CatalogTable,
	CatalogView,
	RenderedView,
} from "../../projector/Catalog.js"
import { ddl } from "../../projector/Ddl.js"
import * as Declaration from "../../projector/Declaration.js"
import type { ProjectorDeclaration } from "../../projector/Declaration.js"
import * as Diff from "../../projector/Diff.js"
import type { DdlPlan } from "../../projector/Diff.js"
import { normaliseExpression } from "../../projector/Parse.js"
import type { DdlParseError } from "../../projector/Parse.js"
import * as SmartTags from "../../projector/postgraphile/SmartTags.js"
import * as Tombstone from "../../projector/Tombstone.js"

const items: ReadonlyArray<SmartTags.Item> = [
	Declaration.enumType("kind", ["A", "B"], { comment: "Kinds." }),
	SmartTags.table(
		"things",
		ddl`CREATE TABLE things (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			kind kind,
			note TEXT,
			n INTEGER NOT NULL DEFAULT 0
		)`,
		{
			lww: ["name"],
			comment: "Things.",
			tags: { omit: ["create", "update", "delete"] },
			columns: { note: "A note." },
		}
	),
	Declaration.index(ddl`CREATE INDEX idx_things_kind ON things (kind) WHERE note IS NULL`),
	Declaration.view("thing_names", ddl`CREATE VIEW thing_names AS SELECT id, name FROM things`, {
		comment: "Names.",
	}),
	Declaration.view("named", ddl`CREATE VIEW named AS SELECT id FROM thing_names`),
]

/** The declaration's items without tags, and its PostGraphile layer. */
const tagged = SmartTags.split(items)

const declared = Declaration.declare(tagged.items)

/**
 * The catalog of a schema the declaration was applied to, as it is stored
 * (`Tombstone.physical`: `things` is the table `things__rows` and the row
 * view `things`), with the layer's smart tags in its comments; views render
 * to their own text.
 */
const applied = (
	authored: ProjectorDeclaration,
	options: { readonly smartTags?: SmartTags.Layer } = { smartTags: tagged.layer }
): Effect.Effect<CatalogModel, DdlParseError> =>
	Effect.gen(function* () {
		const physical = yield* Tombstone.physical(authored)
		const d =
			options.smartTags === undefined ? physical : SmartTags.annotate(options.smartTags, physical)
		const tables = yield* Effect.forEach(d.tables, (t) =>
			Effect.gen(function* () {
				const columns = yield* Effect.forEach(t.columns, (c) =>
					Effect.gen(function* () {
						const def =
							c.default === undefined
								? Option.none()
								: Option.some(yield* normaliseExpression(c.default))
						const gen =
							c.generated === undefined
								? Option.none()
								: Option.some(yield* normaliseExpression(c.generated))
						return {
							name: c.name,
							pgType: c.pgType,
							nullable: c.nullable,
							default: def,
							generated: gen,
							comment: Option.fromNullishOr(c.comment),
						}
					})
				)
				return {
					name: t.name,
					columns,
					primaryKey: t.primaryKey,
					uniques: t.uniques,
					comment: Option.fromNullishOr(t.comment),
				} satisfies CatalogTable
			})
		)
		const indexes = yield* Effect.forEach(d.indexes, (i) =>
			Effect.gen(function* () {
				return {
					name: i.name,
					table: i.table,
					columns: i.columns,
					opclass: i.opclass,
					predicate:
						i.predicate === undefined
							? Option.none()
							: Option.some(yield* normaliseExpression(i.predicate)),
					unique: i.unique,
					method: i.method,
					valid: true,
					constraint: false,
				}
			})
		)
		const views = Arr.map(
			d.views,
			(v): CatalogView => ({
				name: v.name,
				materialized: v.materialized,
				definition: v.text,
				columns: [{ name: "id", pgType: "text" }],
				comment: Option.fromNullishOr(v.comment),
				columnComments: HashMap.fromIterable(
					Arr.getSomes(
						Arr.map(v.columns, (c) =>
							Option.map(Option.fromNullishOr(c.comment), (comment) => [c.name, comment] as const)
						)
					)
				),
			})
		)
		return {
			tables: HashMap.fromIterable(Arr.map(tables, (t) => [t.name, t] as const)),
			indexes: HashMap.fromIterable(Arr.map(indexes, (i) => [i.name, i] as const)),
			views: HashMap.fromIterable(Arr.map(views, (v) => [v.name, v] as const)),
			enums: HashMap.fromIterable(
				Arr.map(
					d.enums,
					(e) =>
						[
							e.name,
							{ name: e.name, values: e.values, comment: Option.fromNullishOr(e.comment) },
						] as const
				)
			),
		}
	})

const renderedAs = (
	catalog: CatalogModel,
	overrides: Record<string, Option.Option<RenderedView>> = {}
) =>
	HashMap.fromIterable(
		Arr.map(
			Arr.fromIterable(HashMap.values(catalog.views)),
			(v) =>
				[
					v.name,
					overrides[v.name] ?? Option.some({ definition: v.definition, columns: v.columns }),
				] as const
		)
	)

const planOf = (
	d: ProjectorDeclaration,
	catalog: CatalogModel,
	rendered = renderedAs(catalog),
	options: { readonly smartTags?: SmartTags.Layer } = { smartTags: tagged.layer }
) =>
	Diff.plan({
		projectorId: "toy",
		schema: "toy",
		declaration: d,
		catalog,
		rendered,
		smartTags: options.smartTags,
	})

const kinds = (plan: DdlPlan) =>
	Arr.map(plan.steps, (s) => `${s.phase === "concurrent" ? "~" : ""}${s.kind} ${s.object}`)

const withTable = (
	catalog: CatalogModel,
	name: string,
	f: (t: CatalogTable) => CatalogTable
): CatalogModel => ({
	...catalog,
	tables: HashMap.modify(catalog.tables, name, f),
})

describe("Diff.plan", () => {
	it.effect("an empty schema: everything is created in the transaction, indexes plainly", () =>
		Effect.gen(function* () {
			const d = yield* declared
			const empty: CatalogModel = {
				tables: HashMap.empty(),
				indexes: HashMap.empty(),
				views: HashMap.empty(),
				enums: HashMap.empty(),
			}
			const plan = yield* planOf(d, empty, HashMap.empty())
			expect(kinds(plan)).toEqual([
				"create enum kind",
				"create table things__rows",
				"create column things__rows.name_at",
				"create column things__rows.name_event",
				"create column things__rows.__created_at",
				"create column things__rows.__created_event",
				"create column things__rows.__deleted",
				"create column things__rows.__deleted_event",
				"create index idx_things_kind",
				"create view things",
				"create view thing_names",
				"create view named",
				"comment enum kind",
				"comment table things__rows",
				"comment view things",
				"comment column things.id",
				"comment column things.name",
				"comment column things.note",
				"comment column things.n",
				"comment column things.name_at",
				"comment column things.name_event",
				"comment view thing_names",
				"comment view named",
			])
			// The stored table: NOT NULL kept on the key only; the row view carries it as @notNull.
			expect(plan.steps[1]?.sql).toBe(
				"CREATE TABLE things__rows (\n  id text PRIMARY KEY,\n  name text,\n  kind kind,\n  note text,\n  n int DEFAULT 0\n)"
			)
			expect(plan.steps[8]?.sql).toBe(
				"CREATE INDEX idx_things_kind ON things__rows (kind) WHERE note IS NULL"
			)
			expect(plan.steps[9]?.sql).toBe(
				`CREATE VIEW "things" AS SELECT r."id", r."name", r."kind", r."note", r."n", r."name_at", r."name_event" FROM "things__rows" AS r WHERE r."__created_event" IS NOT NULL AND (r."__deleted" IS NULL OR (r."__created_at", r."__created_event" COLLATE "C") > (r."__deleted", r."__deleted_event" COLLATE "C") OR (r."name_at", r."name_event" COLLATE "C") > (r."__deleted", r."__deleted_event" COLLATE "C"))`
			)
			expect(Arr.map(Arr.drop(plan.steps, 13).slice(0, 2), (s) => s.sql)).toEqual([
				`COMMENT ON TABLE "toy"."things__rows" IS E'@omit\\nStored rows of things, deleted and shadow rows included: read the view things'`,
				`COMMENT ON VIEW "toy"."things" IS E'@omit create,update,delete\\n@primaryKey id\\nThings.'`,
			])
		})
	)

	it.effect("without the PostGraphile layer: the same steps, and no comment carries a smart tag", () =>
		Effect.gen(function* () {
			const d = yield* declared
			const empty: CatalogModel = {
				tables: HashMap.empty(),
				indexes: HashMap.empty(),
				views: HashMap.empty(),
				enums: HashMap.empty(),
			}
			const tagged = yield* planOf(d, empty, HashMap.empty())
			const plain = yield* planOf(d, empty, HashMap.empty(), {})
			const notes = Arr.filter(plain.steps, (s) => s.kind === "comment")
			expect(Arr.filter(notes, (s) => s.sql.includes("@"))).toEqual([])
			expect(Arr.map(Arr.filter(tagged.steps, (s) => s.kind !== "comment"), (s) => s.sql)).toEqual(
				Arr.map(Arr.filter(plain.steps, (s) => s.kind !== "comment"), (s) => s.sql)
			)
			expect(Arr.map(notes, (s) => s.sql)).toContain(
				`COMMENT ON VIEW "toy"."things" IS E'Things.'`
			)
			expect(Arr.map(notes, (s) => s.sql)).toContain(
				`COMMENT ON TABLE "toy"."things__rows" IS E'Stored rows of things, deleted and shadow rows included: read the view things'`
			)
			// Applied without the layer, there is nothing to do.
			const bare = yield* applied(d, {})
			expect((yield* planOf(d, bare, renderedAs(bare), {})).steps).toEqual([])
		})
	)

	it.effect("the declaration as applied: no steps", () =>
		Effect.gen(function* () {
			const d = yield* declared
			const plan = yield* planOf(d, yield* applied(d))
			expect(plan.steps).toEqual([])
		})
	)

	it.effect("a comment or smart tag that differs is re-applied, and nothing else", () =>
		Effect.gen(function* () {
			const d = yield* declared
			const base = yield* applied(d)
			// A table's comment and column comments live on its row view.
			const catalog: CatalogModel = {
				...base,
				views: HashMap.modify(base.views, "things", (v) => ({
					...v,
					comment: Option.some("@omit\nThings."),
					columnComments: HashMap.remove(v.columnComments, "note"),
				})),
			}
			const plan = yield* planOf(d, catalog)
			expect(kinds(plan)).toEqual(["comment view things", "comment column things.note"])
			expect(Diff.isCommentsOnly(plan)).toBe(true)
			expect(plan.steps[0]?.sql).toBe(
				`COMMENT ON VIEW "toy"."things" IS E'@omit create,update,delete\\n@primaryKey id\\nThings.'`
			)
		})
	)

	it.effect(
		"a nullable column the schema lacks is added; one it has and the declaration lacks is dropped, and the views reading the table are rebuilt",
		() =>
			Effect.gen(function* () {
				const d = yield* declared
				const base = yield* applied(d)
				const added = yield* planOf(
					d,
					withTable(base, "things__rows", (t) => ({
						...t,
						columns: Arr.filter(t.columns, (c) => c.name !== "note"),
					}))
				)
				expect(kinds(added)).toEqual(["add column things__rows.note"])
				expect(added.steps[0]?.sql).toBe(`ALTER TABLE "things__rows" ADD COLUMN "note" text`)
				const extra = {
					name: "old",
					pgType: "text",
					nullable: true,
					default: Option.none(),
					generated: Option.none(),
					comment: Option.none(),
				}
				const dropped = yield* planOf(
					d,
					withTable(base, "things__rows", (t) => ({ ...t, columns: [...t.columns, extra] }))
				)
				expect(kinds(dropped)).toEqual([
					"drop view named",
					"drop view thing_names",
					"drop view things",
					"drop column things__rows.old",
					"create view things",
					"create view thing_names",
					"create view named",
					"comment view things",
					"comment column things.id",
					"comment column things.name",
					"comment column things.note",
					"comment column things.n",
					"comment column things.name_at",
					"comment column things.name_event",
					"comment view thing_names",
					"comment view named",
				])
			})
	)

	it.effect(
		"a column with a default is added with it; a changed default and a dropped NOT NULL are altered",
		() =>
			Effect.gen(function* () {
				const d = yield* declared
				const base = yield* applied(d)
				const added = yield* planOf(
					d,
					withTable(base, "things__rows", (t) => ({
						...t,
						columns: Arr.filter(t.columns, (c) => c.name !== "n"),
					}))
				)
				// Stored non-key columns are nullable (a shadow or tombstone-only row has them null).
				expect(added.steps[0]?.sql).toBe(`ALTER TABLE "things__rows" ADD COLUMN "n" integer DEFAULT 0`)
				const altered = yield* planOf(
					d,
					withTable(base, "things__rows", (t) => ({
						...t,
						columns: Arr.map(t.columns, (c) =>
							c.name === "n"
								? { ...c, default: Option.some("1") }
								: c.name === "note"
									? { ...c, nullable: false }
									: c
						),
					}))
				)
				expect(Arr.map(altered.steps, (s) => s.sql)).toEqual([
					`ALTER TABLE "things__rows" ALTER COLUMN "note" DROP NOT NULL`,
					`ALTER TABLE "things__rows" ALTER COLUMN "n" SET DEFAULT 0`,
				])
			})
	)

	it.effect(
		"drift: a type change, NOT NULL tightened, a NOT NULL column without a default (a plain table), a key change, an enum value removed",
		() =>
			Effect.gen(function* () {
				const d = yield* declared
				const base = yield* applied(d)
				const drifted = withTable(base, "things__rows", (t) => ({
					...t,
					primaryKey: ["id", "name"],
					columns: Arr.map(t.columns, (c) =>
						c.name === "note"
							? { ...c, pgType: "integer" }
							: c.name === "id"
								? { ...c, nullable: true }
								: c
					),
				}))
				const withEnum: CatalogModel = {
					...drifted,
					enums: HashMap.modify(drifted.enums, "kind", (e) => ({ ...e, values: ["A", "C", "B"] })),
				}
				const error = yield* Effect.flip(planOf(d, withEnum))
				expect(error._tag).toBe("DeclarationDriftError")
				expect(new Set(error._tag === "DeclarationDriftError" ? error.drift : [])).toEqual(
					new Set([
						"enum kind: values (A, C, B) are not a prefix of the declared (A, B): a value was removed or reordered",
						"table things__rows: primary key (id,name) → (id)",
						"column things__rows.id: NOT NULL added to an existing column",
						"column things__rows.note: type integer → text",
					])
				)
				// A plain (counter) table keeps its NOT NULL columns.
				const counters = yield* Declaration.declare([
					Declaration.table(
						"counts",
						ddl`CREATE TABLE counts (id TEXT PRIMARY KEY, n INTEGER NOT NULL)`,
						{ deltas: { undo: false } }
					),
				])
				const countsBase = yield* applied(counters)
				const missing = yield* Effect.flip(
					planOf(
						counters,
						withTable(countsBase, "counts", (t) => ({
							...t,
							columns: Arr.filter(t.columns, (c) => c.name !== "n"),
						}))
					)
				)
				expect(missing._tag === "DeclarationDriftError" ? missing.drift : []).toEqual([
					"column counts.n: a NOT NULL column without a default cannot be added to existing rows",
				])
			})
	)

	it.effect("an enum value appended is added", () =>
		Effect.gen(function* () {
			const d = yield* declared
			const base = yield* applied(d)
			const plan = yield* planOf(d, {
				...base,
				enums: HashMap.modify(base.enums, "kind", (e) => ({ ...e, values: ["A"] })),
			})
			expect(Arr.map(plan.steps, (s) => s.sql)).toEqual([
				`ALTER TYPE "toy"."kind" ADD VALUE IF NOT EXISTS 'B'`,
			])
		})
	)

	it.effect(
		"indexes on an existing table: missing → built concurrently; changed or invalid → dropped and rebuilt; undeclared → dropped",
		() =>
			Effect.gen(function* () {
				const d = yield* declared
				const base = yield* applied(d)
				const missing = yield* planOf(d, { ...base, indexes: HashMap.empty() })
				expect(kinds(missing)).toEqual(["~create index idx_things_kind"])
				expect(missing.steps[0]?.sql).toBe(
					"CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_things_kind ON toy.things__rows (kind) WHERE note IS NULL"
				)
				expect(missing.steps[0]?.index?.plain).toBe(
					"CREATE INDEX IF NOT EXISTS idx_things_kind ON toy.things__rows (kind) WHERE note IS NULL"
				)
				const changed = yield* planOf(d, {
					...base,
					indexes: HashMap.modify(base.indexes, "idx_things_kind", (i) => ({
						...i,
						predicate: Option.none(),
					})),
				})
				expect(kinds(changed)).toEqual([
					"~drop index idx_things_kind",
					"~create index idx_things_kind",
				])
				const invalid = yield* planOf(d, {
					...base,
					indexes: HashMap.modify(base.indexes, "idx_things_kind", (i) => ({ ...i, valid: false })),
				})
				expect(kinds(invalid)).toEqual([
					"~drop index idx_things_kind",
					"~create index idx_things_kind",
				])
				const stray = {
					name: "idx_stray",
					table: "things__rows",
					columns: ["name"],
					opclass: [null],
					predicate: Option.none(),
					unique: false,
					method: "btree",
					valid: true,
					constraint: false,
				}
				const undeclared = yield* planOf(d, {
					...base,
					indexes: HashMap.set(base.indexes, "idx_stray", stray),
				})
				expect(kinds(undeclared)).toEqual(["~drop index idx_stray"])
				expect(undeclared.steps[0]?.sql).toBe(`DROP INDEX CONCURRENTLY IF EXISTS "toy"."idx_stray"`)
				// A constraint's index (a primary key) is the table's, never dropped.
				const pkey = yield* planOf(d, {
					...base,
					indexes: HashMap.set(base.indexes, "things_pkey", {
						...stray,
						name: "things_pkey",
						columns: ["id"],
						unique: true,
						constraint: true,
					}),
				})
				expect(pkey.steps).toEqual([])
			})
	)

	it.effect(
		"views: appended columns → CREATE OR REPLACE; otherwise drop with dependents (dependents first) and recreate in order",
		() =>
			Effect.gen(function* () {
				const d = yield* declared
				const base = yield* applied(d)
				const appended = yield* planOf(
					d,
					base,
					renderedAs(base, {
						thing_names: Option.some({
							definition: "other",
							columns: [
								{ name: "id", pgType: "text" },
								{ name: "name", pgType: "text" },
							],
						}),
					})
				)
				expect(kinds(appended)).toEqual(["replace view thing_names"])
				const reshaped = yield* planOf(
					d,
					base,
					renderedAs(base, {
						thing_names: Option.some({
							definition: "other",
							columns: [{ name: "name", pgType: "text" }],
						}),
					})
				)
				expect(kinds(reshaped)).toEqual([
					"drop view named",
					"drop view thing_names",
					"create view thing_names",
					"create view named",
					"comment view thing_names",
					"comment view named",
				])
				const unrenderable = yield* planOf(d, base, renderedAs(base, { named: Option.none() }))
				expect(kinds(unrenderable)).toEqual([
					"drop view named",
					"create view named",
					"comment view named",
				])
			})
	)

	it.effect(
		"a row view the server cannot render yet (its stored table lacks a column the plan adds) is replaced when its columns only grow",
		() =>
			Effect.gen(function* () {
				const tags = yield* Declaration.declare([
					Declaration.table("tags", ddl`CREATE TABLE tags (id TEXT PRIMARY KEY, label TEXT)`),
				])
				const base = yield* applied(tags)
				const narrower: CatalogModel = {
					...withTable(base, "tags__rows", (t) => ({
						...t,
						columns: Arr.filter(t.columns, (c) => c.name !== "label"),
					})),
					views: HashMap.modify(base.views, "tags", (v) => ({
						...v,
						columns: [{ name: "id", pgType: "text" }],
					})),
				}
				const plan = yield* planOf(tags, narrower, renderedAs(narrower, { tags: Option.none() }))
				expect(kinds(plan)).toEqual(["add column tags__rows.label", "replace view tags"])
			})
	)

	it.effect("relations the declaration does not name are left alone and reported", () =>
		Effect.gen(function* () {
			const d = yield* declared
			const base = yield* applied(d)
			const other = {
				name: "legacy",
				columns: [],
				primaryKey: [],
				uniques: [],
				comment: Option.none(),
			}
			const plan = yield* planOf(d, {
				...base,
				tables: HashMap.set(HashMap.set(base.tables, "legacy", other), "projection_checkpoints", {
					...other,
					name: "projection_checkpoints",
				}),
			})
			expect(plan.steps).toEqual([])
			expect(plan.undeclared).toEqual(["legacy"])
		})
	)
})
