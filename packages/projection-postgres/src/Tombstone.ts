/**
 * Stored tombstones and shadow rows for declared projector tables (DR-30,
 * decided 2026-12-13).
 *
 * A tombstoned table `t` is stored as the base table `t__rows`, and `t` is a
 * view over it that readers (lookups, restates, PostGraphile, raw SQL) use as
 * before. The stored table holds what the intent algebra keeps
 * (`internal/ModelTable.ts`) and a plain table cannot:
 *
 * - `__deleted`, `__deleted_event`: the row's tombstone, the greatest delete
 *   stamp (delete = max by stamp). A delete never removes the row; it sets the
 *   tombstone and resets every stamped group written at or below it to
 *   unwritten: its stamp `(-infinity, '')` and the columns it owns
 *   (`TableModel.groupColumns`) their empty value, the default or null, so a
 *   revival by another group does not show them. A group write stamped
 *   at or below the tombstone loses in any arrival order; one stamped after it
 *   revives the row. The touch column is the greatest stamp time among the
 *   parts left visible (the creating stamp and the written groups'), kept by
 *   every upsert and delete.
 * - `__created_at`, `__created_event`: the stamp of the creating intent (the
 *   insert part, min by stamp). `NULL` marks a **shadow row**: an upsert that
 *   arrived before its row's creation, kept hidden until the creating intent
 *   completes it; and a delete that arrived before anything else. The default
 *   (`-infinity`, `''`) marks a row created outside the emitter (a raw
 *   `INSERT` through the view, a row that existed before the migration) as
 *   created first.
 *
 * Non-key columns are nullable in the stored table (a shadow row has its
 * insert-only columns null, a tombstone-only row everything); the view
 * carries the declared `NOT NULL` as its columns' `notNull`. The view
 * shows a row when it is created and either has no tombstone or has a part
 * stamped after it: what `ModelTable.isLive` says. It is a plain projection
 * with a `WHERE`, so it stays automatically updatable.
 *
 * The catalog diff owns the view: `physical` turns a declaration into the
 * relations it is stored as (the stored table, the row view, indexes on the
 * stored table), and `Diff.plan` plans that like any declared view. The
 * table's comment and column comments move to the view. The PostGraphile
 * layer (`postgraphile/SmartTags.ts`) gives the view the table's smart tags,
 * `@primaryKey` and `@unique`, and makes the stored table `@omit`.
 *
 * Deleted rows are never removed. A pruning rule (a tombstone is safe to drop
 * once no write stamped at or below it can still arrive: every device's
 * acknowledged sync position is past it) is not part of this; see DR-30.
 *
 * Not exported by any published entry point (DR-15): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 */
import * as SqlClient from "effect/sql/SqlClient"
import { Effect, Option } from "effect"
import * as Arr from "effect/Array"
import type * as SqlError from "effect/sql/SqlError"

import type {
	ColumnModel,
	ColumnSpec,
	IndexModel,
	ProjectorDeclaration,
	TableModel,
	ViewModel,
} from "./Declaration.js"
import { field, list, str } from "../../projection/src/Ast.js"
import type { AstNode, DdlParseError } from "../../projection/src/Ast.js"
import * as ParseLazy from "./ParseLazy.js"
import { quoteIdent } from "../../projection/src/SqlText.js"

// ============================================================================
// Names and columns
// ============================================================================

export const STORED_SUFFIX = "__rows"

/** The base table a tombstoned table is stored as. */
export const storedName = (table: string): string => `${table}${STORED_SUFFIX}`

/** The relation the emitter writes: the stored table, or the table itself. */
export const relationOf = (model: Pick<TableModel, "name" | "tombstones">): string =>
	model.tombstones ? storedName(model.name) : model.name

export const DELETED_AT = "__deleted"
export const DELETED_EVENT = "__deleted_event"
export const CREATED_AT = "__created_at"
export const CREATED_EVENT = "__created_event"

/** The unwritten stamp: what an unwritten group's stamp columns hold. */
export const UNWRITTEN_AT = `'-infinity'::timestamp with time zone`
export const UNWRITTEN_EVENT = `''::text`

/** The columns the stored table adds, with defaults as `pg_get_expr` prints them. */
export const hiddenColumns: ReadonlyArray<ColumnModel> = [
	{
		name: CREATED_AT,
		pgType: "timestamp with time zone",
		nullable: true,
		default: UNWRITTEN_AT,
	},
	{ name: CREATED_EVENT, pgType: "text", nullable: true, default: UNWRITTEN_EVENT },
	{ name: DELETED_AT, pgType: "timestamp with time zone", nullable: true },
	{ name: DELETED_EVENT, pgType: "text", nullable: true },
]

/** `(alias.at, alias.event)` as a stamp, compared by bytes like `Intent.StampOrder`. */
export const stampTuple = (alias: string, at: string, event: string): string =>
	`(${alias}.${quoteIdent(at)}, ${alias}.${quoteIdent(event)} COLLATE "C")`

// ============================================================================
// The physical declaration
// ============================================================================

const constraintsOf = (nodes: ReadonlyArray<AstNode>): ReadonlyArray<AstNode> =>
	Arr.getSomes(Arr.map(nodes, (n) => field(n, "Constraint")))

/**
 * The table's `CREATE TABLE` creating the stored table, `NOT NULL` dropped
 * from non-key columns. An effect-qb table's model carries it, so its
 * text is not parsed.
 */
const storedText = (table: TableModel): Effect.Effect<string, DdlParseError> =>
	table.storedText !== undefined
		? Effect.succeed(table.storedText)
		: Effect.flatMap(ParseLazy.load, ({ deparse, parseDeclaration }) =>
				Effect.map(parseDeclaration(table.text), (parsed) =>
		deparse({
			CreateStmt: {
				...parsed.ast,
				relation: {
					...Option.getOrElse(field(parsed.ast, "relation"), () => ({})),
					relname: storedName(table.name),
				},
				tableElts: Arr.map(list(parsed.ast, "tableElts"), (elt) =>
					Option.match(field(elt, "ColumnDef"), {
						onNone: () => elt,
						onSome: (def) =>
							Option.exists(str(def, "colname"), (c) => Arr.contains(table.primaryKey, c))
								? elt
								: {
										ColumnDef: {
											...def,
											constraints: Arr.filter(
												list(def, "constraints"),
												(c) =>
													!Arr.some(constraintsOf([c]), (x) => x.contype === "CONSTR_NOTNULL")
											),
										},
									},
					})
				),
			},
		})
				)
			)

const plainColumn = (c: ColumnModel, key: ReadonlyArray<string>): ColumnModel => ({
	name: c.name,
	pgType: c.pgType,
	nullable: !Arr.contains(key, c.name),
	...(c.default === undefined ? {} : { default: c.default }),
	...(c.generated === undefined ? {} : { generated: c.generated }),
})

const storedTable = (table: TableModel): Effect.Effect<TableModel, DdlParseError> =>
	Effect.map(storedText(table), (text) => ({
		...table,
		name: storedName(table.name),
		statementName: storedName(table.name),
		columns: [...Arr.map(table.columns, (c) => plainColumn(c, table.primaryKey)), ...hiddenColumns],
		comment: `Stored rows of ${table.name}, deleted and shadow rows included: read the view ${table.name}`,
		text,
		addedColumns: [...table.addedColumns, ...Arr.map(hiddenColumns, (c) => c.name)],
	}))

/**
 * When the view shows a row: created, and no tombstone or a part stamped
 * after it (the creating intent, or a stamped group; a delete resets the
 * groups at or below it, so a group still written is after it).
 */
export const visible = (table: Pick<TableModel, "lww" | "stamps">, alias: string): string => {
	const tombstone = stampTuple(alias, DELETED_AT, DELETED_EVENT)
	const parts = [
		stampTuple(alias, CREATED_AT, CREATED_EVENT),
		...Arr.map(table.lww, (g) => {
			const stamp = table.stamps[g] ?? { at: `${g}_at`, event: `${g}_event` }
			return stampTuple(alias, stamp.at, stamp.event)
		}),
	]
	return `${alias}.${quoteIdent(CREATED_EVENT)} IS NOT NULL AND (${alias}.${quoteIdent(DELETED_AT)} IS NULL OR ${Arr.map(parts, (p) => `${p} > ${tombstone}`).join(" OR ")})`
}

/** The row view: the declared columns of the rows `visible` shows. */
export const rowView = (table: TableModel): ViewModel => ({
	name: table.name,
	statementName: table.name,
	text: `SELECT ${Arr.map(table.columns, (c) => `r.${quoteIdent(c.name)}`).join(", ")} FROM ${quoteIdent(storedName(table.name))} AS r WHERE ${visible(table, "r")}`,
	dependsOn: [storedName(table.name)],
	materialized: false,
	...(table.comment === undefined ? {} : { comment: table.comment }),
	columns: Arr.filter(
		Arr.map(
			table.columns,
			(c): { readonly name: string } & ColumnSpec => ({
				name: c.name,
				...(c.comment === undefined ? {} : { comment: c.comment }),
				...(c.nullable ? {} : { notNull: true }),
			})
		),
		(c) => Object.keys(c).length > 1
	),
})

/**
 * The columns of a row view, in order, when `view` is the row view of one of
 * the physical declaration's stored `tables`.
 */
export const rowViewColumns = (
	view: Pick<ViewModel, "name" | "dependsOn">,
	tables: ReadonlyArray<Pick<TableModel, "name" | "columns">>
): Option.Option<ReadonlyArray<string>> =>
	view.dependsOn.length === 1 && view.dependsOn[0] === storedName(view.name)
		? Option.map(
				Arr.findFirst(tables, (t) => t.name === storedName(view.name)),
				(t) =>
					Arr.filter(
						Arr.map(t.columns, (c) => c.name),
						(c) => !Arr.some(hiddenColumns, (h) => h.name === c)
					)
			)
		: Option.none()

/** An index on a tombstoned table, retargeted to the stored table (an effect-qb index carries it). */
const storedIndex = (index: IndexModel): Effect.Effect<IndexModel, DdlParseError> =>
	index.storedText !== undefined
		? Effect.succeed({ ...index, table: storedName(index.table), text: index.storedText })
		: Effect.flatMap(ParseLazy.load, ({ deparse, parseDeclaration }) =>
				Effect.map(parseDeclaration(index.text), (parsed) => ({
					...index,
					table: storedName(index.table),
					text: deparse({
						IndexStmt: {
							...parsed.ast,
							relation: {
								...Option.getOrElse(field(parsed.ast, "relation"), () => ({})),
								relname: storedName(index.table),
							},
						},
					}),
				}))
			)

/**
 * The relations a declaration is stored as: each tombstoned table as its
 * stored table plus its row view (before the declared views, which may read
 * it), indexes on a tombstoned table on its stored table.
 */
export const physical = (
	declaration: ProjectorDeclaration
): Effect.Effect<ProjectorDeclaration, DdlParseError> =>
	Effect.gen(function* () {
		const tombstoned = Arr.filter(declaration.tables, (t) => t.tombstones)
		const names = Arr.map(tombstoned, (t) => t.name)
		return {
			...declaration,
			tables: yield* Effect.forEach(declaration.tables, (t) =>
				t.tombstones ? storedTable(t) : Effect.succeed(t)
			),
			views: [...Arr.map(tombstoned, rowView), ...declaration.views],
			indexes: yield* Effect.forEach(declaration.indexes, (i) =>
				Arr.contains(names, i.table) ? storedIndex(i) : Effect.succeed(i)
			),
		}
	})

// ============================================================================
// The migration
// ============================================================================

const relkind = (schema: string, name: string) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		sql<{ kind: string | null }>`
			SELECT (SELECT c.relkind::text FROM pg_class c
			        WHERE c.oid = to_regclass(format('%I.%I', ${schema}::text, ${name}::text))) AS kind
		`.withoutTransform.pipe(Effect.map((rows) => Option.fromNullishOr(rows[0]?.kind)))
	)

const isTable = (kind: Option.Option<string>) => Option.exists(kind, (k) => k === "r" || k === "p")

/**
 * Brings existing tombstoned tables to the stored shape: a declared table
 * that is still a base table under its own name (created before tombstones) is
 * renamed to its stored name. The catalog diff then adds the hidden columns
 * (their defaults mark every existing row created and not deleted), drops
 * `NOT NULL` from non-key columns, moves the comments, creates the row view
 * and rebuilds the declared views that read the table (they still name the
 * renamed table). Re-runnable: a table already renamed, or not created yet,
 * is left alone. Returns what it renamed.
 */
export const migrate = (
	schema: string,
	declaration: ProjectorDeclaration
): Effect.Effect<ReadonlyArray<string>, SqlError.SqlError, SqlClient.SqlClient> =>
	Effect.map(
		Effect.forEach(
			Arr.filter(declaration.tables, (t) => t.tombstones),
			(table) =>
				Effect.gen(function* () {
					const own = yield* relkind(schema, table.name)
					const stored = yield* relkind(schema, storedName(table.name))
					if (!isTable(own) || Option.isSome(stored)) return Option.none<string>()
					const sql = yield* SqlClient.SqlClient
					yield* sql.unsafe(
						`ALTER TABLE ${quoteIdent(schema)}.${quoteIdent(table.name)} RENAME TO ${quoteIdent(storedName(table.name))}`
					)
					return Option.some(`${table.name} → ${storedName(table.name)}`)
				})
		),
		Arr.getSomes
	)
