/**
 * The declaration model (projector runtime plan P0.2; findings F§4.1, §4.6).
 *
 * A projector declares its tables, indexes, views and enums as `ddl`
 * statements plus options (comment, column comments, LWW groups). Smart tags
 * are not part of the model: the PostGraphile layer
 * (`postgraphile/SmartTags.ts`) holds them beside it.
 * `declare` parses them into `TableModel` / `IndexModel` / `ViewModel` /
 * `EnumModel`, shaped like effect-qb's `TableModel` / `ColumnModel` so the
 * Effect 4 port is a swap. Statements that cannot be read become `problems`
 * (Diagnostics of kind `NOT_A_CREATE`); `Lint.lint` checks the rest.
 *
 * A table may instead be declared with effect-qb's `Table.make`
 * (`qb/QbTable.ts`): its item carries the models read from the
 * effect-qb table, so `declare` passes them through and the parser
 * (`ParseLazy.ts`) is never loaded for it.
 */
import { Effect, HashSet, Match, Option, pipe } from "effect"
import * as Arr from "effect/Array"
import type { Diagnostic } from "./Lint.js"
import type { ParsedStatement, StatementKind } from "./Parse.js"
import * as ParseLazy from "./ParseLazy.js"
import * as QbLoaded from "./qb/QbLoaded.js"
import type * as QbTable from "./qb/QbTable.js"
import type { Ddl } from "@causalog/projection"
import { Ast } from "@causalog/projection/internal"

// ============================================================================
// Options (what the author writes beside the DDL)
// ============================================================================

export interface ColumnSpec {
	readonly comment?: string
	/**
	 * A view column that is never null (a view's columns are nullable to its
	 * readers otherwise). A tombstoned table's row view sets it from the
	 * column's `NOT NULL`; the PostGraphile layer renders it as `@notNull`.
	 */
	readonly notNull?: boolean
}

/**
 * An LWW stamp group: its name (stamped by `<g>_at` and `<g>_event`), or its
 * name with the stamp columns the DDL already has under other names, and the
 * columns the group owns.
 *
 * A group owns its `columns` when given; otherwise the column named like the
 * group, when the table has one (`name` owns `name`); otherwise (`row`)
 * every column no other part of the declaration places: not a key, stamp,
 * touch or generated column, not another group's (a restated group owns the
 * column named like it), not `insertOnly`. A delete that resets the group
 * resets its columns to their empty value (the default, or null), and a
 * write of the group sets all of them, an omitted one to its empty value.
 */
export type LwwGroup =
	| string
	| {
			readonly group: string
			readonly at?: string
			readonly event?: string
			readonly columns?: ReadonlyArray<string>
			/**
			 * Which write wins: the latest stamp (the default) or the
			 * earliest. Every upsert of the group must say the same.
			 */
			readonly wins?: "latest" | "earliest"
			/**
			 * Columns of the group compared before the stamp, in order (`min`,
			 * `max`): the winner is the greatest (or, `earliest`, the least)
			 * `(rank, stamp)`. Text compares by code point (`COLLATE "C"`).
			 */
			readonly rank?: ReadonlyArray<string>
	  }

/**
 * A stamp group's order when it is not plain last-writer-wins: which
 * write wins and the columns compared before the stamp. A table with one takes
 * no delete (an ordered group keeps only its winner, which a tombstone cannot
 * split; `ORDERED_DELETE`, DR-78). A projector that needs an earliest value
 * and deletes keeps the ordered group in a separate table with no delete.
 */
export interface GroupOrder {
	readonly wins: "latest" | "earliest"
	readonly rank: ReadonlyArray<string>
}

export interface TableOptions {
	readonly comment?: string
	/** Column comments: the text, or a {@link ColumnSpec}. */
	readonly columns?: Readonly<Record<string, string | ColumnSpec>>
	/**
	 * Tables whose rows this table's rows reference (its parents): the emitter
	 * writes parents first and deletes children first. The PostGraphile layer
	 * adds its `@foreignKey` targets.
	 */
	readonly dependsOn?: ReadonlyArray<string>
	/**
	 * LWW stamp groups. A named group adds `<g>_at TIMESTAMPTZ NOT NULL` and
	 * `<g>_event TEXT NOT NULL` unless the DDL declares them (the PostGraphile
	 * layer omits both); a group with its own stamp columns uses those, which
	 * the DDL must declare.
	 */
	readonly lww?: ReadonlyArray<LwwGroup>
	/**
	 * Insert-only columns (what a creating intent's `insert` sets): no LWW
	 * group owns them, so a delete keeps them. Needed only beside a group that
	 * owns the columns no one else places (`row`, {@link LwwGroup}).
	 */
	readonly insertOnly?: ReadonlyArray<string>
	/**
	 * Groups whose columns only restates write (a recompute's output): written
	 * unconditionally, with no stamp. A restate runs once per key per batch, so
	 * there is one writer.
	 */
	readonly restated?: ReadonlyArray<string>
	/**
	 * A `TIMESTAMPTZ` column kept at the greatest stamp time of the writes the
	 * row has seen (an `updated_at`): set on insert, `GREATEST` on update. It
	 * equals what an `updated_at = GREATEST(updated_at, occurred_at)` beside
	 * each guarded write gives, in any arrival order.
	 */
	readonly touch?: string
	/** Delta columns; `undo` gives the table a contribution log (P1.4). */
	readonly deltas?: { readonly undo: boolean }
	/** Parsed for the name only: no lint, no diff (escape hatch 3, F§4.5). */
	readonly unchecked?: boolean
}

export interface ViewOptions {
	readonly comment?: string
	readonly columns?: Readonly<Record<string, string | ColumnSpec>>
}

// ============================================================================
// Models
// ============================================================================

export interface ColumnModel {
	readonly name: string
	/** The type as `format_type` prints it: `integer`, `timestamp with time zone`, `day_of_week[]`. */
	readonly pgType: string
	readonly nullable: boolean
	/** Default expression, deparsed. */
	readonly default?: string
	/** `GENERATED ALWAYS AS (…) STORED` expression, deparsed. */
	readonly generated?: string
	readonly comment?: string
}

export interface TableModel {
	readonly name: string
	/** The name the statement creates (equal to `name` unless the declaration is wrong). */
	readonly statementName: string
	readonly columns: ReadonlyArray<ColumnModel>
	readonly primaryKey: ReadonlyArray<string>
	readonly uniques: ReadonlyArray<ReadonlyArray<string>>
	/** CHECK expressions, deparsed. */
	readonly checks: ReadonlyArray<string>
	readonly partitioned: boolean
	readonly comment?: string
	/** Parent tables (`TableOptions.dependsOn`), unqualified. */
	readonly dependsOn: ReadonlyArray<string>
	/** The LWW group names. */
	readonly lww: ReadonlyArray<string>
	/** Each LWW group's stamp columns. */
	readonly stamps: Readonly<Record<string, { readonly at: string; readonly event: string }>>
	/**
	 * The columns each LWW group owns ({@link LwwGroup}): what a delete resets
	 * to empty and what a write of the group sets.
	 */
	readonly groupColumns: Readonly<Record<string, ReadonlyArray<string>>>
	/** The groups that are not plain last-writer-wins, and their order; absent when none. */
	readonly groupOrder?: Readonly<Record<string, GroupOrder>>
	readonly restated: ReadonlyArray<string>
	readonly touch?: string
	readonly deltas?: { readonly undo: boolean }
	readonly unchecked: boolean
	/**
	 * Whether the table is stored with tombstones and shadow rows (DR-30,
	 * `Tombstone.ts`): every checked table without `deltas`. A counter
	 * table keeps its plain shape: its rows exist while something counts in
	 * them, and a delete on it stays causal.
	 */
	readonly tombstones: boolean
	readonly text: string
	/** Columns the model adds to what the DDL creates (LWW stamps it leaves out). */
	readonly addedColumns: ReadonlyArray<string>
	/**
	 * Where the model came from: a DDL string (absent), or an effect-qb table,
	 * whose statements the emitter renders as effect-qb plans.
	 */
	readonly source?: "effect-qb"
	/**
	 * The `CREATE TABLE` of the stored table (`Tombstone.ts`), rendered with
	 * the model: set for an effect-qb table, whose text is not parsed.
	 */
	readonly storedText?: string
}

export interface IndexModel {
	readonly name: string
	readonly table: string
	/** Column names, or deparsed expressions. */
	readonly columns: ReadonlyArray<string>
	/** The operator class per column, `null` for the default. */
	readonly opclass: ReadonlyArray<string | null>
	readonly predicate?: string
	readonly unique: boolean
	readonly method: string
	readonly text: string
	/** Declared with effect-qb: plain columns only, rendered without the parser. */
	readonly source?: "effect-qb"
	/** The index on the stored table (`Tombstone.ts`): set for an effect-qb index. */
	readonly storedText?: string
}

export interface ViewModel {
	readonly name: string
	readonly statementName: string
	/** The query, deparsed (libpg_query's canonical form). */
	readonly text: string
	/** Relations the query reads (its range tables, CTEs excluded); `schema.name` when qualified. */
	readonly dependsOn: ReadonlyArray<string>
	readonly materialized: boolean
	readonly comment?: string
	readonly columns: ReadonlyArray<{ readonly name: string } & ColumnSpec>
}

export interface EnumModel {
	readonly name: string
	readonly values: ReadonlyArray<string>
	readonly comment?: string
}

export interface ProjectorDeclaration {
	readonly tables: ReadonlyArray<TableModel>
	readonly indexes: ReadonlyArray<IndexModel>
	readonly views: ReadonlyArray<ViewModel>
	readonly enums: ReadonlyArray<EnumModel>
	/** Statements that could not be read as the declaration asked (`NOT_A_CREATE`). */
	readonly problems: ReadonlyArray<Diagnostic>
}

/**
 * Column base types the emitter carries (P0.4's carrier map), as
 * `format_type` names. A column of another type is `UNTYPED_COLUMN` unless the
 * declaration names it (`.enum`, `knownTypes`) or the table is `unchecked`.
 */
export const KNOWN_COLUMN_TYPES: HashSet.HashSet<string> = HashSet.make(
	"text",
	"character varying",
	"integer",
	"bigint",
	"smallint",
	"numeric",
	"double precision",
	"real",
	"boolean",
	"date",
	"time without time zone",
	"timestamp with time zone",
	"jsonb",
	"uuid",
	"geometry",
	"geography"
)

// ============================================================================
// Declaration items (what the builder collects)
// ============================================================================

export type DeclarationItem =
	| {
			readonly _tag: "Table"
			readonly name: string
			readonly ddl: Ddl.DdlText
			readonly options: TableOptions
	  }
	| { readonly _tag: "Index"; readonly ddl: Ddl.DdlText }
	| {
			/** A table whose models are already read (an effect-qb table, `qb/QbTable.ts`). */
			readonly _tag: "Modelled"
			readonly name: string
			readonly table: TableModel
			readonly indexes: ReadonlyArray<IndexModel>
			readonly problems: ReadonlyArray<Diagnostic>
	  }
	| {
			/**
			 * An effect-qb table (`.table(Table.make(…))`), read into a `Modelled`
			 * item when declared: effect-qb is loaded then, not when the builder
			 * is imported (`qb/QbLoaded.ts`).
			 */
			readonly _tag: "QbTable"
			readonly name: string
			readonly table: QbTable.AnyTable
			readonly options: QbTable.Options
	  }
	| {
			readonly _tag: "View"
			readonly name: string
			readonly ddl: Ddl.DdlText
			readonly options: ViewOptions
	  }
	| {
			readonly _tag: "Enum"
			readonly name: string
			readonly values: ReadonlyArray<string>
			readonly comment?: string
	  }

export const table = (name: string, ddl: Ddl.DdlText, options: TableOptions = {}): DeclarationItem => ({
	_tag: "Table",
	name,
	ddl,
	options,
})

export const index = (ddl: Ddl.DdlText): DeclarationItem => ({ _tag: "Index", ddl })

export const view = (name: string, ddl: Ddl.DdlText, options: ViewOptions = {}): DeclarationItem => ({
	_tag: "View",
	name,
	ddl,
	options,
})

export const enumType = (
	name: string,
	values: ReadonlyArray<string>,
	options: { readonly comment?: string } = {}
): DeclarationItem => ({ _tag: "Enum", name, values, ...options })

// ============================================================================
// Types
// ============================================================================

/** `pg_catalog` internal names → `format_type` names. */
const TYPE_NAMES: Readonly<Record<string, string>> = {
	int: "integer",
	int4: "integer",
	integer: "integer",
	int8: "bigint",
	int2: "smallint",
	bool: "boolean",
	float8: "double precision",
	float4: "real",
	varchar: "character varying",
	bpchar: "character",
	decimal: "numeric",
	timestamptz: "timestamp with time zone",
	timestamp: "timestamp without time zone",
	time: "time without time zone",
	timetz: "time with time zone",
}

/** A type name as `format_type` prints it (`int4` → `integer`), else as given. */
export const formatTypeName = (raw: string): string => TYPE_NAMES[raw] ?? raw

/** PostGIS spatial subtypes as `format_type` spells them (the parser lowercases them). */
const SPATIAL_SUBTYPES: Readonly<Record<string, string>> = Object.fromEntries(
	Arr.flatMap(
		[
			"Geometry",
			"Point",
			"LineString",
			"Polygon",
			"MultiPoint",
			"MultiLineString",
			"MultiPolygon",
			"GeometryCollection",
		],
		(t) =>
			Arr.map(
				["", "Z", "M", "ZM"],
				(suffix) => [`${t}${suffix}`.toLowerCase(), `${t}${suffix}`] as const
			)
	)
)

const isSpatial = (base: string) => base === "geometry" || base === "geography"

type Deparse = (node: Ast.AstNode) => string

const typmodText = (deparse: Deparse, base: string, node: Ast.AstNode): string =>
	pipe(
		Ast.unwrap(node),
		Option.filter(([kind]) => kind === "ColumnRef" && isSpatial(base)),
		Option.flatMap(([, body]) => Arr.last(Ast.svals(Ast.list(body, "fields")))),
		Option.map((name) => SPATIAL_SUBTYPES[name] ?? name),
		Option.getOrElse(() => deparse(node))
	)

/** A `TypeName` node as `format_type` would print it. */
export const normaliseType = (deparse: Deparse, typeName: Ast.AstNode): string => {
	const names = Ast.svals(Ast.list(typeName, "names"))
	const raw = Option.getOrElse(Arr.last(names), () => "")
	const base = TYPE_NAMES[raw] ?? raw
	const mods = Ast.list(typeName, "typmods")
	const withMods =
		mods.length === 0 ? base : `${base}(${Arr.map(mods, (m) => typmodText(deparse, base, m)).join(",")})`
	return `${withMods}${"[]".repeat(Ast.list(typeName, "arrayBounds").length)}`
}

/** The base of a type: no typmods, no array brackets (`numeric(10,2)[]` → `numeric`). */
export const baseType = (pgType: string): string =>
	pgType.replace(/\[\]/g, "").replace(/\(.*\)$/, "")

/** The numeric types (base names): a scalar column of one is what a delta may add to. */
export const NUMERIC_TYPES: ReadonlyArray<string> = [
	"integer",
	"bigint",
	"smallint",
	"numeric",
	"double precision",
	"real",
]

/** A scalar numeric column type: one a delta may add to (`integer`, `numeric(10,2)`; not `integer[]`). */
export const isDeltaType = (pgType: string): boolean =>
	!pgType.endsWith("[]") && NUMERIC_TYPES.includes(baseType(pgType))

// ============================================================================
// Statement → model
// ============================================================================

const constraintsOf = (nodes: ReadonlyArray<Ast.AstNode>): ReadonlyArray<Ast.AstNode> =>
	Arr.getSomes(Arr.map(nodes, (n) => Ast.field(n, "Constraint")))

const exprText = (deparse: Deparse, c: Ast.AstNode, key: string): Option.Option<string> =>
	Option.map(Ast.field(c, key), deparse)

const keysOf = (c: Ast.AstNode): ReadonlyArray<string> => Ast.svals(Ast.list(c, "keys"))

const columnSpec = (spec: string | ColumnSpec | undefined): ColumnSpec =>
	spec === undefined ? {} : typeof spec === "string" ? { comment: spec } : spec

const withSpec = (column: ColumnModel, spec: ColumnSpec): ColumnModel => ({
	...column,
	...(spec.comment === undefined ? {} : { comment: spec.comment }),
})

const tableModel = (
	deparse: Deparse,
	name: string,
	parsed: ParsedStatement,
	options: TableOptions
): TableModel => {
	const elements = Ast.list(parsed.ast, "tableElts")
	const tableConstraints = constraintsOf(elements)
	const columnDefs = Arr.getSomes(Arr.map(elements, (n) => Ast.field(n, "ColumnDef")))
	const columnPk = Arr.getSomes(
		Arr.map(columnDefs, (def) =>
			Arr.some(constraintsOf(Ast.list(def, "constraints")), (c) => c.contype === "CONSTR_PRIMARY")
				? Ast.str(def, "colname")
				: Option.none()
		)
	)
	const primaryKey = Arr.appendAll(
		columnPk,
		Arr.flatMap(
			Arr.filter(tableConstraints, (c) => c.contype === "CONSTR_PRIMARY"),
			keysOf
		)
	)
	const declared = Arr.map(columnDefs, (def): ColumnModel => {
		const name = Option.getOrElse(Ast.str(def, "colname"), () => "")
		const constraints = constraintsOf(Ast.list(def, "constraints"))
		const has = (contype: string) => Arr.some(constraints, (c) => c.contype === contype)
		const expr = (contype: string, key: string) =>
			Option.flatMap(
				Arr.findFirst(constraints, (c) => c.contype === contype),
				(c) => exprText(deparse, c, key)
			)
		return {
			name,
			pgType: Option.match(Ast.field(def, "typeName"), { onNone: () => "", onSome: (t) => normaliseType(deparse, t) }),
			nullable: !(has("CONSTR_NOTNULL") || has("CONSTR_PRIMARY") || Arr.contains(primaryKey, name)),
			...Option.match(expr("CONSTR_DEFAULT", "raw_expr"), {
				onNone: () => ({}),
				onSome: (d) => ({ default: d }),
			}),
			...Option.match(expr("CONSTR_GENERATED", "raw_expr"), {
				onNone: () => ({}),
				onSome: (g) => ({ generated: g }),
			}),
		}
	})
	const columnUniques = Arr.getSomes(
		Arr.map(columnDefs, (def) =>
			Arr.some(constraintsOf(Ast.list(def, "constraints")), (c) => c.contype === "CONSTR_UNIQUE")
				? Option.map(Ast.str(def, "colname"), (c) => [c])
				: Option.none()
		)
	)
	return assemble(name, options, {
		statementName: parsed.name,
		declared,
		primaryKey,
		uniques: Arr.appendAll(
			columnUniques,
			Arr.map(
				Arr.filter(tableConstraints, (c) => c.contype === "CONSTR_UNIQUE"),
				keysOf
			)
		),
		checks: Arr.appendAll(
			Arr.flatMap(columnDefs, (def) =>
				Arr.getSomes(
					Arr.map(
						Arr.filter(
							constraintsOf(Ast.list(def, "constraints")),
							(c) => c.contype === "CONSTR_CHECK"
						),
						(c) => exprText(deparse, c, "raw_expr")
					)
				)
			),
			Arr.getSomes(
				Arr.map(
					Arr.filter(tableConstraints, (c) => c.contype === "CONSTR_CHECK"),
					(c) => exprText(deparse, c, "raw_expr")
				)
			)
		),
		partitioned: Option.isSome(Ast.field(parsed.ast, "partspec")),
		text: parsed.text,
	})
}

/** What a table's statement declares, read by the parser or from an effect-qb table. */
export interface DeclaredTable {
	readonly statementName: string
	/** The columns the statement creates, in order. */
	readonly declared: ReadonlyArray<ColumnModel>
	readonly primaryKey: ReadonlyArray<string>
	readonly uniques: ReadonlyArray<ReadonlyArray<string>>
	readonly checks: ReadonlyArray<string>
	readonly partitioned: boolean
	readonly text: string
}

/**
 * The columns each LWW group owns ({@link LwwGroup}): its `columns`, else the
 * column named like it, else (one group at most) every column nothing else
 * places.
 */
const groupColumnsOf = (
	options: TableOptions,
	table: DeclaredTable,
	lww: ReadonlyArray<string>,
	stamps: Readonly<Record<string, { readonly at: string; readonly event: string }>>
): Readonly<Record<string, ReadonlyArray<string>>> => {
	const names = HashSet.fromIterable(Arr.map(table.declared, (c) => c.name))
	const explicit = (group: string): Option.Option<ReadonlyArray<string>> =>
		Option.flatMap(
			Arr.findFirst(options.lww ?? [], (g) => typeof g !== "string" && g.group === group),
			(g) => (typeof g === "string" ? Option.none() : Option.fromNullishOr(g.columns))
		)
	const placed = Option.liftPredicate((group: string) => HashSet.has(names, group))
	const known = Arr.map(lww, (g) => [g, Option.orElse(explicit(g), () => Option.map(placed(g), (c) => [c]))] as const)
	const taken = HashSet.fromIterable([
		...table.primaryKey,
		...Arr.flatMap(Object.values(stamps), (s) => [s.at, s.event]),
		...(options.touch === undefined ? [] : [options.touch]),
		...(options.insertOnly ?? []),
		...Arr.getSomes(Arr.map(options.restated ?? [], placed)),
		...Arr.flatMap(known, ([, cs]) => Option.getOrElse(cs, () => [])),
		...Arr.map(
			Arr.filter(table.declared, (c) => c.generated !== undefined),
			(c) => c.name
		),
	])
	const rest = Arr.filter(
		Arr.map(table.declared, (c) => c.name),
		(c) => !HashSet.has(taken, c)
	)
	return Object.fromEntries(
		Arr.map(known, ([g, cs]) => [g, Option.getOrElse(cs, () => rest)] as const)
	)
}

/**
 * A table's model from what its statement declares and its options: the LWW
 * stamp columns the statement leaves out, column comments, the flags. Shared
 * by the DDL-string path and the effect-qb path (`qb/QbTable.ts`).
 */
export const assemble = (name: string, options: TableOptions, table: DeclaredTable): TableModel => {
	const declared = table.declared
	const groups = options.lww ?? []
	const lww = Arr.map(groups, (g) => (typeof g === "string" ? g : g.group))
	const stamps = Object.fromEntries(
		Arr.map(groups, (g) =>
			typeof g === "string"
				? ([g, { at: `${g}_at`, event: `${g}_event` }] as const)
				: ([g.group, { at: g.at ?? `${g.group}_at`, event: g.event ?? `${g.group}_event` }] as const)
		)
	)
	// Groups stamped by `<g>_at` / `<g>_event`, which the model adds when the DDL leaves them out.
	const named = Arr.map(
		Arr.filter(groups, (g) => typeof g === "string" || (g.at === undefined && g.event === undefined)),
		(g) => (typeof g === "string" ? g : g.group)
	)
	const declaredNames = HashSet.fromIterable(Arr.map(declared, (c) => c.name))
	const stampColumns = Arr.flatMap(
		named,
		(group): ReadonlyArray<ColumnModel> =>
			Arr.filter(
				[
					{ name: `${group}_at`, pgType: "timestamp with time zone", nullable: false },
					{ name: `${group}_event`, pgType: "text", nullable: false },
				],
				(c) => !HashSet.has(declaredNames, c.name)
			)
	)
	const stampNames = HashSet.fromIterable(Arr.flatMap(named, (g) => [`${g}_at`, `${g}_event`]))
	const columns = Arr.map(Arr.appendAll(declared, stampColumns), (column) => {
		const spec = columnSpec(options.columns?.[column.name])
		return HashSet.has(stampNames, column.name)
			? withSpec(column, {
					comment:
						spec.comment ?? `Stamp of the act that set ${column.name.replace(/_(at|event)$/, "")}.`,
				})
			: withSpec(column, spec)
	})
	const ordered = Arr.flatMap(groups, (g) =>
		typeof g === "string" || ((g.wins ?? "latest") === "latest" && (g.rank ?? []).length === 0)
			? []
			: [[g.group, { wins: g.wins ?? "latest", rank: g.rank ?? [] }] as const]
	)
	return {
		name,
		statementName: table.statementName,
		columns,
		primaryKey: table.primaryKey,
		uniques: table.uniques,
		checks: table.checks,
		partitioned: table.partitioned,
		...(options.comment === undefined ? {} : { comment: options.comment }),
		dependsOn: options.dependsOn ?? [],
		lww,
		stamps,
		groupColumns: groupColumnsOf(options, table, lww, stamps),
		...(ordered.length === 0 ? {} : { groupOrder: Object.fromEntries(ordered) }),
		restated: options.restated ?? [],
		...(options.touch === undefined ? {} : { touch: options.touch }),
		...(options.deltas === undefined ? {} : { deltas: options.deltas }),
		unchecked: options.unchecked === true,
		tombstones: options.unchecked !== true && options.deltas === undefined,
		text: table.text,
		addedColumns: Arr.map(stampColumns, (c) => c.name),
	}
}

const indexModel = (deparse: Deparse, parsed: ParsedStatement): IndexModel => {
	const elems = Arr.getSomes(Arr.map(Ast.list(parsed.ast, "indexParams"), (p) => Ast.field(p, "IndexElem")))
	return {
		name: parsed.name,
		table: pipe(
			Ast.field(parsed.ast, "relation"),
			Option.flatMap((r) => Ast.str(r, "relname")),
			Option.getOrElse(() => "")
		),
		columns: Arr.map(elems, (e) =>
			Option.getOrElse(Ast.str(e, "name"), () =>
				Option.match(Ast.field(e, "expr"), { onNone: () => "", onSome: (x) => `(${deparse(x)})` })
			)
		),
		opclass: Arr.map(elems, (e) => Option.getOrNull(Arr.last(Ast.svals(Ast.list(e, "opclass"))))),
		...Option.match(exprText(deparse, parsed.ast, "whereClause"), {
			onNone: () => ({}),
			onSome: (predicate) => ({ predicate }),
		}),
		unique: parsed.ast.unique === true,
		method: Option.getOrElse(Ast.str(parsed.ast, "accessMethod"), () => "btree"),
		text: parsed.text,
	}
}

/** Every node of a kind anywhere under `node`. */
const collect = (node: unknown, kind: string): ReadonlyArray<Ast.AstNode> =>
	Array.isArray(node)
		? Arr.flatMap(node, (n) => collect(n, kind))
		: Ast.isNode(node)
			? Arr.flatMap(Object.entries(node), ([key, value]) =>
					key === kind && Ast.isNode(value) ? [value, ...collect(value, kind)] : collect(value, kind)
				)
			: []

/** The relations a query reads: its range tables, minus the names its CTEs define. */
export const rangeTables = (query: Ast.AstNode): ReadonlyArray<string> => {
	const ctes = HashSet.fromIterable(
		Arr.getSomes(Arr.map(collect(query, "CommonTableExpr"), (cte) => Ast.str(cte, "ctename")))
	)
	const relations = Arr.getSomes(
		Arr.map(collect(query, "RangeVar"), (rv) =>
			Option.map(Ast.str(rv, "relname"), (rel) =>
				Option.match(Ast.str(rv, "schemaname"), {
					onNone: () => rel,
					onSome: (schema) => `${schema}.${rel}`,
				})
			)
		)
	)
	return Arr.dedupe(Arr.filter(relations, (rel) => !HashSet.has(ctes, rel)))
}

const viewModel = (
	deparse: Deparse,
	name: string,
	parsed: ParsedStatement,
	options: ViewOptions
): ViewModel => {
	const query = Option.getOrElse(Ast.field(parsed.ast, "query"), () => ({}))
	return {
		name,
		statementName: parsed.name,
		text: deparse(query),
		dependsOn: rangeTables(query),
		materialized: parsed.kind === "materialized_view",
		...(options.comment === undefined ? {} : { comment: options.comment }),
		columns: Arr.map(Object.entries(options.columns ?? {}), ([column, spec]) => ({
			name: column,
			...columnSpec(spec),
		})),
	}
}

// ============================================================================
// declare
// ============================================================================

interface Parsed {
	readonly tables: ReadonlyArray<TableModel>
	readonly indexes: ReadonlyArray<IndexModel>
	readonly views: ReadonlyArray<ViewModel>
	readonly enums: ReadonlyArray<EnumModel>
	readonly problems: ReadonlyArray<Diagnostic>
}

const none: Parsed = { tables: [], indexes: [], views: [], enums: [], problems: [] }

const notACreate = (declaration: string, detail: string): Parsed => ({
	...none,
	problems: [{ kind: "NOT_A_CREATE", detail, declaration }],
})

const expecting = (
	item: { readonly ddl: Ddl.DdlText },
	declaration: string,
	slot: string,
	kinds: ReadonlyArray<StatementKind>,
	model: (deparse: Deparse, parsed: ParsedStatement) => Parsed
): Effect.Effect<Parsed> =>
	Effect.flatMap(ParseLazy.load, (p) =>
		Effect.map(p.parseDeclaration(item.ddl), (parsed) =>
			Arr.contains(kinds, parsed.kind)
				? model(p.deparse, parsed)
				: notACreate(
						declaration,
						`${slot} takes ${kinds.join(" or ")}, got a ${parsed.kind} statement`
					)
		)
	).pipe(
		Effect.catchTag("DdlParseError", (e) =>
			Effect.succeed(
				notACreate(declaration, `${e.kind === "SYNTAX" ? "syntax error: " : ""}${e.reason}`)
			)
		)
	)

const declareItem = (item: DeclarationItem): Effect.Effect<Parsed> =>
	pipe(
		Match.value(item),
		Match.tagsExhaustive({
			Table: (t) =>
				expecting(t, t.name, ".table", ["table"], (deparse, parsed) => ({
					...none,
					tables: [tableModel(deparse, t.name, parsed, t.options)],
				})),
			Index: (i) =>
				expecting(i, "index", ".index", ["index"], (deparse, parsed) => ({
					...none,
					indexes: [indexModel(deparse, parsed)],
				})),
			View: (v) =>
				expecting(v, v.name, ".view", ["view", "materialized_view"], (deparse, parsed) => ({
					...none,
					views: [viewModel(deparse, v.name, parsed, v.options)],
				})),
			QbTable: (q) =>
				Effect.flatMap(QbLoaded.loadTable, (qb) => declareItem(qb.item(q.table, q.options))),
			Modelled: (m) =>
				Effect.succeed({
					...none,
					tables: [m.table],
					indexes: m.indexes,
					problems: m.problems,
				}),
			Enum: (e) =>
				Effect.succeed({
					...none,
					enums: [
						{
							name: e.name,
							values: e.values,
							...(e.comment === undefined ? {} : { comment: e.comment }),
						},
					],
				}),
		})
	)

/** Parses every item; statements that cannot be read land in `problems`. */
export const declare = (
	items: ReadonlyArray<DeclarationItem>
): Effect.Effect<ProjectorDeclaration> =>
	Effect.forEach(items, declareItem).pipe(
		Effect.map((parts) =>
			Arr.reduce(parts, none, (acc, p) => ({
				tables: [...acc.tables, ...p.tables],
				indexes: [...acc.indexes, ...p.indexes],
				views: [...acc.views, ...p.views],
				enums: [...acc.enums, ...p.enums],
				problems: [...acc.problems, ...p.problems],
			}))
		)
	)
