/**
 * Carriers: how a column's values travel to Postgres. A statement reads N
 * rows of typed columns as a sub-select over either `unnest` of one array
 * parameter per column or `jsonb_to_recordset` of one JSON parameter
 * ({@link source}). An array parameter is typed from the column's declared
 * type where the driver has a binary codec for it ({@link arrayParam}); every
 * other type keeps the text path.
 *
 * Not exported by any published entry point (DR-15): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 * @module
 */
import { DateTime, Option } from "effect"
import * as Arr from "effect/Array"

import { baseType } from "./Declaration.js"
import { SqlText } from "@causalog/projection/internal"

/** How a statement's rows travel: `auto` is `recordset` only for statements with an array column. */
export type Carrier = "auto" | "unnest" | "recordset"

export const isArrayType = (pgType: string): boolean => pgType.endsWith("[]")

const spatial = (pgType: string): Option.Option<"geometry" | "geography"> => {
	const base = baseType(pgType)
	return base === "geometry" || base === "geography" ? Option.some(base) : Option.none()
}

/** The cast of the column's array parameter in the `unnest` form. */
export const arrayCast = (pgType: string): string =>
	Option.isSome(spatial(pgType)) ? "text[]" : `${baseType(pgType)}[]`

/** The column's type in the `jsonb_to_recordset` column definition list. */
export const recordType = (pgType: string): string =>
	Option.isSome(spatial(pgType)) ? "text" : pgType

/** The select-list expression that turns the carried value into the column's value. */
const wrap = (pgType: string, expr: string): string =>
	Option.match(spatial(pgType), {
		onNone: () => expr,
		onSome: (kind) =>
			kind === "geometry" ? `ST_GeomFromEWKT(${expr})` : `ST_GeogFromText(${expr})`,
	})

const isJsonb = (pgType: string) => baseType(pgType) === "jsonb" && !isArrayType(pgType)

/** A JS value as a JSON-able value: `DateTime` as ISO text; the rest as is. */
export const plain = (value: unknown): unknown =>
	DateTime.isDateTime(value)
		? DateTime.formatIso(value)
		: value instanceof Date
			? value.toISOString()
			: value

/** A value as an element of an untyped array parameter (the text path). */
const paramValue = (pgType: string, value: unknown): unknown =>
	value === undefined || value === null
		? null
		: isJsonb(pgType)
			? JSON.stringify(plain(value))
			: plain(value)

// ============================================================================
// The text path: what the driver infers
// ============================================================================

const INT4_MIN = -2_147_483_648
const INT4_MAX = 2_147_483_647

/**
 * The element type `@effect/sql-pg` infers for one array element
 * (`inferScalar`, PgConnection.ts; same in 4.1.1 and 4.2.1): a number is
 * int4, int8 or float8 by its value. `other` for what a literal cannot carry
 * (a `Date`, bytes, a typed `PgTypes` parameter): those stay native.
 */
const inferredElementType = (
	value: unknown
): "int4" | "int8" | "float8" | "text" | "bool" | "other" =>
	typeof value === "number"
		? Number.isInteger(value) && value >= INT4_MIN && value <= INT4_MAX
			? "int4"
			: Number.isSafeInteger(value)
				? "int8"
				: "float8"
		: typeof value === "bigint"
			? "int8"
			: typeof value === "string"
				? "text"
				: typeof value === "boolean"
					? "bool"
					: "other"

/**
 * An array as `@effect/sql-pg` can bind it when no column type is known (the
 * classic builders' tagged templates) or the column's type has no typed path.
 * The driver infers an array parameter's element OID from its values, never
 * from the statement's `::type[]` cast or column (`inferParameter`,
 * PgConnection.ts), and throws when typed elements disagree ("Array parameter
 * elements must have the same inferred OID": `[31, 31.25]` is int4 then
 * float8, `[1, 5e9]` int4 then int8). Such an array goes over as the Postgres
 * array literal instead (a plain, untyped string), which the backend parses
 * against the placeholder's `::type[]` or the column like any other untyped
 * string parameter. An array the driver binds as it is stays native.
 *
 * Since `@effect/sql-pg` 4.2.0 the driver does the same itself for an array
 * of only strings and nulls, so only the mixed-number case is left here.
 */
export const bindableArray = (elements: ReadonlyArray<unknown>): unknown => {
	const types = Arr.dedupe(
		Arr.map(
			Arr.filter(elements, (v) => v !== null),
			inferredElementType
		)
	)
	const literal = types.length > 1 && !types.includes("other")
	return literal ? SqlText.arrayLiteral(elements) : elements
}

// ============================================================================
// The typed path: an array OID from the column's declared type
// ============================================================================

/**
 * `@effect/sql-pg`'s `PgTypes.Parameter` (4.2): a value with the OID it is
 * encoded as, which the driver binds as it is, in binary, instead of
 * inferring a type from the values. Built structurally because the driver is
 * not a runtime dependency of this package; `Carriers.test.ts` checks that
 * `PgTypes.isParameter` accepts it and that the OIDs are `PgTypes.OID`'s.
 */
export const PARAMETER_TYPE_ID = "~@effect/sql-pg/PgTypes/Parameter"

export interface TypedArray {
	readonly [PARAMETER_TYPE_ID]: typeof PARAMETER_TYPE_ID
	readonly oid: number
	readonly value: ReadonlyArray<unknown>
}

const typedArray = (oid: number, value: ReadonlyArray<unknown>): TypedArray => ({
	[PARAMETER_TYPE_ID]: PARAMETER_TYPE_ID,
	oid,
	value,
})

/** No element: the value does not fit the element codec, so the column takes the text path. */
const UNFIT: unique symbol = Symbol("UNFIT")

interface ElementType {
	/** The array type's OID (`PgTypes.OID.<type>Array`). */
	readonly arrayOid: number
	/** The element as the codec takes it, or {@link UNFIT}. */
	readonly element: (value: unknown) => unknown
}

const integerIn =
	(min: number, max: number) =>
	(v: unknown): unknown =>
		typeof v === "number" && Number.isInteger(v) && v >= min && v <= max ? v : UNFIT

const number = (v: unknown): unknown => (typeof v === "number" ? v : UNFIT)

const string = (v: unknown): unknown => (typeof v === "string" ? v : UNFIT)

/**
 * The declared types bound as typed arrays, by base type (`format_type`'s
 * names). Geometry and geography (EWKT text), enums, domains, `numeric` (a
 * JS number has no exact decimal text), dates and every other type keep the
 * text path: the driver binds their values untyped and the backend parses
 * them against the placeholder's `::type[]`.
 */
export const ELEMENT_TYPES: Readonly<Record<string, ElementType>> = {
	boolean: { arrayOid: 1000, element: (v) => (typeof v === "boolean" ? v : UNFIT) },
	smallint: { arrayOid: 1005, element: integerIn(-32_768, 32_767) },
	integer: { arrayOid: 1007, element: integerIn(INT4_MIN, INT4_MAX) },
	bigint: {
		arrayOid: 1016,
		element: (v) =>
			typeof v === "bigint" ? v : typeof v === "number" && Number.isSafeInteger(v) ? BigInt(v) : UNFIT,
	},
	real: { arrayOid: 1021, element: number },
	"double precision": { arrayOid: 1022, element: number },
	text: { arrayOid: 1009, element: string },
	"character varying": { arrayOid: 1015, element: string },
	"timestamp with time zone": {
		arrayOid: 1185,
		element: (v) =>
			DateTime.isDateTime(v)
				? new Date(DateTime.toEpochMillis(v))
				: v instanceof Date && !Number.isNaN(v.getTime())
					? v
					: UNFIT,
	},
	jsonb: {
		arrayOid: 3807,
		element: (v) => {
			const p = plain(v)
			return JSON.stringify(p) === undefined ? UNFIT : p
		},
	},
}

/**
 * A column's values as the `unnest($n::<type>[])` parameter: a typed array
 * ({@link TypedArray}) with the array OID of the column's declared type when
 * {@link ELEMENT_TYPES} has it and every value fits its codec; else the text
 * path ({@link bindableArray}), as for geometry, enums and domains. The
 * placeholder keeps its explicit `::type[]` cast either way.
 */
export const arrayParam = (pgType: string, values: ReadonlyArray<unknown>): unknown => {
	const type = isArrayType(pgType) ? undefined : ELEMENT_TYPES[baseType(pgType)]
	if (type !== undefined) {
		const elements = Arr.map(values, (v) => (v === undefined || v === null ? null : type.element(v)))
		if (!Arr.contains(elements, UNFIT)) return typedArray(type.arrayOid, elements)
	}
	return bindableArray(Arr.map(values, (v) => paramValue(pgType, v)))
}

// ============================================================================
// Sources: N rows of typed columns, as a sub-select
// ============================================================================

export interface SourceColumn {
	readonly name: string
	readonly pgType: string
	readonly values: ReadonlyArray<unknown>
}

export interface Source {
	/** `SELECT <columns> FROM unnest(…)` / `FROM jsonb_to_recordset(…)`, columns already wrapped. */
	readonly select: string
	readonly params: ReadonlyArray<unknown>
}

export const source = (
	columns: ReadonlyArray<SourceColumn>,
	rows: number,
	carrier: Carrier
): Source => {
	const recordset =
		carrier === "recordset" ||
		(carrier === "auto" && Arr.some(columns, (c) => isArrayType(c.pgType)))
	const selectList = Arr.map(
		columns,
		(c) => `${wrap(c.pgType, `r.${SqlText.quoteIdent(c.name)}`)} AS ${SqlText.quoteIdent(c.name)}`
	).join(", ")
	if (recordset) {
		const records = Arr.map(Arr.range(0, rows - 1), (i) =>
			Object.fromEntries(Arr.map(columns, (c) => [c.name, plain(c.values[i] ?? null)] as const))
		)
		return {
			select: `SELECT ${selectList} FROM jsonb_to_recordset($1::jsonb) AS r(${Arr.map(
				columns,
				(c) => `${SqlText.quoteIdent(c.name)} ${recordType(c.pgType)}`
			).join(", ")})`,
			params: [JSON.stringify(records)],
		}
	}
	return {
		select: `SELECT ${selectList} FROM unnest(${Arr.map(
			columns,
			(c, i) => `$${i + 1}::${arrayCast(c.pgType)}`
		).join(", ")}) AS r(${Arr.map(columns, (c) => SqlText.quoteIdent(c.name)).join(", ")})`,
		params: Arr.map(columns, (c) => arrayParam(c.pgType, c.values)),
	}
}
