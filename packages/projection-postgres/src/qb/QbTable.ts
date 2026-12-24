/**
 * Projector tables declared with effect-qb's `Table.make` (DR-79;
 * findings F§4.6), beside the DDL-string form, which stays the escape hatch
 * for PostGIS columns, views, functions and anything below.
 *
 * {@link item} reads the declaration model straight from the effect-qb table:
 * columns (type, nullability, default, generated), the primary key, unique
 * constraints and plain column indexes (effect-qb's `Index.make`, or the
 * cheaper `indexes` option, {@link Options}). The `CREATE TABLE`, the stored
 * table's `CREATE TABLE` (`Tombstone.ts`) and each `CREATE INDEX` are
 * rendered by effect-qb's Postgres renderer, so nothing is parsed and
 * `pgsql-parser` is never loaded for such a table. What the effect-qb path
 * does not read becomes a `NOT_A_CREATE` problem naming the string form:
 * a schema other than the projector's, an index with expressions, a
 * predicate, an `INCLUDE` or a method other than btree.
 *
 * Row types come from the table ({@link Rows}): `Table.SelectOf` for the
 * column types, over the columns `Table.InsertOf` writes (generated columns
 * left out), the primary key from the table's type, the numeric columns
 * from the row types, the LWW groups from the options. They replace the
 * `Rows.render` generator for these tables.
 *
 * {@link timestamptz} is the column a projector stamps with: effect-qb's
 * portable `Column.datetime()` is `timestamp` (without time zone) and
 * `Pg.Column.timestamptz()` narrows the table to Postgres, so a portable
 * custom column of kind `timestamptz` carries `DateTime.Utc` instead; SQLite
 * takes the type name as written.
 *
 * effect-qb is an optional peer of `@causalog/projection-postgres`: the
 * `./qb` entry exports this module, and the package's root reaches it only
 * through `QbLoaded.ts`, on the first declaration of an effect-qb table, so
 * the root loads and runs without effect-qb.
 *
 * @module
 */
import { Column, Query, Table } from "effect-qb"
import * as Pg from "effect-qb/postgres"
import * as Schema from "effect/Schema"
import * as Arr from "effect/Array"

import * as Declaration from "../Declaration.js"
import type { ColumnModel, DeclarationItem, IndexModel, TableOptions } from "../Declaration.js"
import type { Diagnostic } from "../Lint.js"
import * as Tombstone from "../Tombstone.js"
import * as QbLoaded from "./QbLoaded.js"
import * as QbStatements from "./QbStatements.js"

// A model read here is rendered by the effect-qb statements: the root's upsert and delete find them through
// `QbLoaded.ts`, which imports no effect-qb.
QbLoaded.register({
	supports: QbStatements.supports,
	tombstonedUpsert: QbStatements.tombstonedUpsert,
	tombstonedDelete: QbStatements.tombstonedDelete,
})

// ============================================================================
// Columns
// ============================================================================

/**
 * A `timestamptz` column whose rows carry `DateTime.Utc`, portable (the
 * table still renders for SQLite).
 */
export const timestamptz = () =>
	Column.custom(Schema.DateTimeUtcFromString, {
		dialect: "standard",
		kind: "timestamptz",
		family: "datetime",
		runtime: "instant",
		compareGroup: "datetime",
		castTargets: ["datetime", "text"],
		traits: { ordered: true },
	} as const)

// ============================================================================
// Types
// ============================================================================

/** Any effect-qb table a projector may declare. */
export type AnyTable = Table.AnyTable

/** The table's name, literal. */
export type NameOf<T extends AnyTable> = T[typeof Table.TypeId]["name"]

/** A table's name. */
export const nameOf = (table: AnyTable): string => table[Table.TypeId].name

/** The primary-key columns. */
export type KeyOf<T extends AnyTable> = T[typeof Table.TypeId]["primaryKey"][number] & string

/** The writable columns (generated ones left out), each with its selected type. */
export type RowOf<T extends AnyTable> = {
	readonly [K in keyof Table.InsertOf<T>]-?: Table.SelectOf<T>[K & keyof Table.SelectOf<T>]
}

/** The non-key columns a delta may add to: their rows are numbers. */
export type NumericOf<T extends AnyTable> = {
	readonly [K in keyof RowOf<T>]-?: K extends KeyOf<T>
		? never
		: [NonNullable<RowOf<T>[K]>] extends [number]
			? K
			: never
}[keyof RowOf<T>] &
	string

/** One table's rows, as `Rows.TableRows` (`Row<"x">` is `Table.SelectOf`). */
export interface TableRows<T extends AnyTable, Groups extends string = never> {
	readonly row: RowOf<T>
	readonly key: KeyOf<T>
	readonly numeric: NumericOf<T>
	readonly groups: Groups
}

/**
 * A projector's rows from its effect-qb tables, for `Projector.intents`:
 * `Rows<typeof things | typeof renames, { things: "name" | "size" }>`.
 */
export type Rows<
	Tables extends AnyTable,
	Groups extends { readonly [name: string]: string } = {},
> = {
	readonly [T in Tables as NameOf<T>]: TableRows<
		T,
		NameOf<T> extends keyof Groups ? Groups[NameOf<T>] & string : never
	>
}

// ============================================================================
// The model
// ============================================================================

/** effect-qb's portable kinds and Postgres DDL names as `format_type` prints them. */
const TYPE_NAMES: Readonly<Record<string, string>> = {
	int: "integer",
	int2: "smallint",
	int4: "integer",
	int8: "bigint",
	bigint: "bigint",
	real: "real",
	float4: "real",
	float8: "double precision",
	number: "numeric",
	decimal: "numeric",
	bool: "boolean",
	datetime: "timestamp without time zone",
	timestamp: "timestamp without time zone",
	timestamptz: "timestamp with time zone",
	time: "time without time zone",
	timetz: "time with time zone",
	blob: "bytea",
	varchar: "character varying",
	char: "character",
}

/** A column's DDL type as `format_type` prints it: `int` → `integer`, `varchar(20)[]` → `character varying(20)[]`. */
export const pgTypeOf = (ddlType: string): string => {
	const match = /^([^([]+)(\([^)]*\))?((?:\[\])*)$/.exec(ddlType.trim().toLowerCase())
	if (match === null) return ddlType
	const [, base = "", mods = "", dims = ""] = match
	const name = TYPE_NAMES[base.trim()] ?? Declaration.formatTypeName(base.trim())
	return `${name}${mods.replace(/\s+/g, "")}${dims}`
}

const renderer = Pg.Renderer.make()

/** Renders a DDL plan for Postgres. */
const render = (plan: unknown): string =>
	renderer.render(plan as Parameters<typeof renderer.render>[0]).sql

const optionsOf = (table: AnyTable): ReadonlyArray<Pg.Metadata.TableOptionSpec> =>
	Pg.Metadata.toTableModel(table).options

/**
 * A table derived from a declared one: its column definitions under another
 * name, `NOT NULL` dropped from non-key columns when `relax`, `extra` columns
 * after them, and its keys, uniques, checks and foreign keys (indexes are
 * separate statements).
 */
export const derive = (
	table: AnyTable,
	name: string,
	options: { readonly relax: boolean; readonly extra?: Readonly<Record<string, unknown>> }
): AnyTable => {
	const primaryKey = table[Table.TypeId].primaryKey as ReadonlyArray<string>
	const definitions = (table as unknown as { readonly columns: Record<string, unknown> }).columns
	const columns = {
		...Object.fromEntries(
			Object.entries(definitions).map(([column, definition]) => [
				column,
				!options.relax || Arr.contains(primaryKey, column)
					? definition
					: Column.nullable(definition as Parameters<typeof Column.nullable>[0]),
			])
		),
		...options.extra,
	}
	const made = Table.make(name, columns as Parameters<typeof Table.make>[1]) as unknown as {
		readonly pipe: (...options: ReadonlyArray<unknown>) => AnyTable
	}
	// A key declared on its column (`Column.primaryKey`) is in the definitions
	// already; the table's options list it too.
	const inlineKey = Object.values(definitions).some(
		(d) => (d as { readonly metadata?: ColumnFlags }).metadata?.primaryKey === true
	)
	const constraints = Arr.filter(
		optionsOf(table),
		(o) =>
			(o.kind === "primaryKey" && !inlineKey) ||
			o.kind === "unique" ||
			o.kind === "check" ||
			o.kind === "foreignKey"
	)
	return constraints.length === 0
		? (made as unknown as AnyTable)
		: made.pipe(...Arr.map(constraints, (o) => Table.option(o)))
}

/** The stored table (`Tombstone.ts`): the table under the stored name, `NOT NULL` dropped from non-key columns. */
const storedTable = (table: AnyTable): AnyTable =>
	derive(table, Tombstone.storedName(table[Table.TypeId].name), { relax: true })

interface ColumnFlags {
	readonly unique?: boolean
	readonly primaryKey?: boolean
}

const unsupported = (name: string, detail: string): Diagnostic => ({
	kind: "NOT_A_CREATE",
	declaration: name,
	detail: `${detail}: not on the effect-qb path, declare it with the DDL-string form`,
})

interface ReadIndexes {
	readonly indexes: ReadonlyArray<IndexModel>
	readonly problems: ReadonlyArray<Diagnostic>
}

/** An index on plain columns, declared beside the table (cheaper to check than `Index.make`). */
export interface IndexOption<Column extends string = string> {
	readonly name?: string
	readonly columns: readonly [Column, ...ReadonlyArray<Column>]
	readonly unique?: boolean
}

/** The table's column names. */
export type ColumnOf<T extends AnyTable> = keyof T[typeof Table.TypeId]["fields"] & string

/** The string form's options, plus indexes on plain columns. */
export type Options<T extends AnyTable = AnyTable> = TableOptions & {
	/**
	 * Indexes on plain columns, rendered by effect-qb (`Query.createIndex`).
	 * effect-qb's own `Index.make` works too, and costs far more to check:
	 * about 300,000 type instantiations for the first in a program in its
	 * `.pipe` form (28,000 table-first) and 5,700 to 12,000 for each further
	 * table (`bench/types`).
	 */
	readonly indexes?: ReadonlyArray<IndexOption<ColumnOf<T>>>
}

interface IndexSpec {
	readonly name: string
	readonly columns: ReadonlyArray<string>
	readonly unique: boolean
	/** Why the effect-qb path cannot take it, if it cannot. */
	readonly refused?: string
}

/** The indexes effect-qb's options declare (`Index.make`, `Pg.Column.index`). */
const declaredIndexes = (table: AnyTable): ReadonlyArray<IndexSpec> =>
	Arr.flatMap(optionsOf(table), (o): ReadonlyArray<IndexSpec> => {
		if (o.kind !== "index") return []
		const keys: ReadonlyArray<Pg.Metadata.IndexKeySpec> =
			o.keys ?? Arr.map(o.columns ?? [], (column) => ({ kind: "column" as const, column }))
		const plain = Arr.every(
			keys,
			(k) =>
				k.kind === "column" &&
				k.order === undefined &&
				k.nulls === undefined &&
				k.operatorClass === undefined &&
				k.collation === undefined
		)
		const columns = Arr.flatMap(keys, (k) => (k.kind === "column" ? [k.column] : []))
		const refused =
			!plain ||
			columns.length === 0 ||
			o.predicate !== undefined ||
			(o.include?.length ?? 0) > 0 ||
			(o.method !== undefined && o.method !== "btree")
		return [
			{
				name: o.name ?? `${table[Table.TypeId].name}_${columns.join("_")}_idx`,
				columns,
				unique: o.unique === true,
				...(refused
					? { refused: "an index with expressions, ordering, a predicate, INCLUDE or a non-btree method" }
					: {}),
			},
		]
	})

const indexesOf = (
	table: AnyTable,
	stored: AnyTable,
	options: ReadonlyArray<IndexOption>
): ReadIndexes => {
	const name = table[Table.TypeId].name
	const known = Object.keys(table[Table.TypeId].fields)
	const specs: ReadonlyArray<IndexSpec> = [
		...declaredIndexes(table),
		...Arr.map(options, (o): IndexSpec => {
			const unknown = Arr.filter(o.columns, (c) => !Arr.contains(known, c))
			return {
				name: o.name ?? `${name}_${o.columns.join("_")}_idx`,
				columns: o.columns,
				unique: o.unique === true,
				...(unknown.length === 0 ? {} : { refused: `columns ${unknown.join(", ")} are not ${name}'s` }),
			}
		}),
	]
	const parts = Arr.map(specs, (spec): ReadIndexes => {
		if (spec.refused !== undefined) return { indexes: [], problems: [unsupported(spec.name, spec.refused)] }
		const statement = (target: AnyTable) =>
			render(
				(Query.createIndex as (t: unknown, c: unknown, o: unknown) => unknown)(target, spec.columns, {
					name: spec.name,
					unique: spec.unique,
				})
			)
		return {
			indexes: [
				{
					name: spec.name,
					table: name,
					columns: spec.columns,
					opclass: Arr.map(spec.columns, () => null),
					unique: spec.unique,
					method: "btree",
					text: statement(table),
					source: "effect-qb",
					storedText: statement(stored),
				},
			],
			problems: [],
		}
	})
	return {
		indexes: Arr.flatMap(parts, (p) => p.indexes),
		problems: Arr.flatMap(parts, (p) => p.problems),
	}
}

/**
 * The declaration item of an effect-qb table: its models read from the
 * table, its statements rendered by effect-qb. `options` are the string
 * form's (`lww`, `restated`, `touch`, `deltas`, comments, `dependsOn`) and
 * `indexes`.
 */
export const item = <T extends AnyTable>(table: T, options: Options<T> = {}): DeclarationItem => {
	const state = table[Table.TypeId]
	const name = state.name
	const metadata = Pg.Metadata.toTableModel(table)
	const primaryKey = [...state.primaryKey]
	const declared = Arr.map(
		metadata.columns,
		(c): ColumnModel => ({
			name: c.name,
			pgType: pgTypeOf(c.ddlType),
			nullable: c.nullable && !Arr.contains(primaryKey, c.name),
			...(c.generated || c.defaultSql === undefined ? {} : { default: c.defaultSql }),
			...(c.generatedSql === undefined ? {} : { generated: c.generatedSql }),
		})
	)
	const columnUniques = Arr.flatMap(metadata.columns, (c): ReadonlyArray<ReadonlyArray<string>> => {
		const flags = (c.column as { readonly metadata?: ColumnFlags } | undefined)?.metadata
		return flags?.unique === true && flags.primaryKey !== true ? [[c.name]] : []
	})
	const uniques = [
		...columnUniques,
		...Arr.flatMap(metadata.options, (o): ReadonlyArray<ReadonlyArray<string>> =>
			o.kind === "unique" ? [Arr.map(o.columns, String)] : []
		),
	]
	const checks = Arr.flatMap(metadata.options, (o) =>
		o.kind === "check" ? [Pg.Metadata.renderDdlExpressionSql(o.predicate)] : []
	)
	const stored = storedTable(table)
	const { indexes: indexOptions, ...tableOptions } = options
	const read = indexesOf(table, stored, (indexOptions ?? []) as ReadonlyArray<IndexOption>)
	const schemaProblems =
		state.schemaName === undefined || state.schemaName === "public"
			? []
			: [unsupported(name, `schema ${state.schemaName}: the projector binds its schema at run time`)]
	const model = Declaration.assemble(name, tableOptions, {
		statementName: name,
		declared,
		primaryKey,
		uniques,
		checks,
		partitioned: false,
		text: render(Query.createTable(table as Parameters<typeof Query.createTable>[0])),
	})
	return {
		_tag: "Modelled",
		name,
		table: {
			...model,
			source: "effect-qb",
			storedText: render(Query.createTable(stored as Parameters<typeof Query.createTable>[0])),
		},
		indexes: read.indexes,
		problems: [...schemaProblems, ...read.problems],
	}
}
