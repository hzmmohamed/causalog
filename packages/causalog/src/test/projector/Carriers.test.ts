/**
 * Typed array parameters (T38): an array OID from the column's declared type,
 * as `@effect/sql-pg`'s `PgTypes.Parameter`, for each typed declared type;
 * the text path for the rest. Round trips through Postgres are in
 * `Carriers.pg.test.ts`.
 */
import { describe, expect, it } from "@effect/vitest"
import { PgTypes } from "@effect/sql-pg"
import { DateTime, Result } from "effect"

import * as Carriers from "../../projector/Carriers.js"

const at = DateTime.makeUnsafe("2026-12-13T10:00:00.123Z")

/** Per typed declared type: its array OID in `PgTypes.OID`, and values that fit (with a null). */
const typed = [
	{ pgType: "boolean", oid: PgTypes.OID.boolArray, values: [true, false, null] },
	{ pgType: "smallint", oid: PgTypes.OID.int2Array, values: [-32_768, 0, 32_767, null] },
	{ pgType: "integer", oid: PgTypes.OID.int4Array, values: [-2_147_483_648, 31, 2_147_483_647, null] },
	{ pgType: "bigint", oid: PgTypes.OID.int8Array, values: [1, 5_000_000_000, 9_007_199_254_740_991n, null] },
	{ pgType: "real", oid: PgTypes.OID.float4Array, values: [31, 31.25, null] },
	{ pgType: "double precision", oid: PgTypes.OID.float8Array, values: [31, 31.25, 5e9, -0.5, null] },
	{ pgType: "text", oid: PgTypes.OID.textArray, values: ["a", 'quote"d \\ {b,c}', "NULL", null] },
	{ pgType: "character varying(20)", oid: PgTypes.OID.varcharArray, values: ["a", null] },
	{ pgType: "timestamp with time zone", oid: PgTypes.OID.timestamptzArray, values: [at, new Date(0), null] },
	{ pgType: "jsonb", oid: PgTypes.OID.jsonbArray, values: [{ a: 1 }, "s", 2, [true], null] },
] as const

describe("Carriers.arrayParam: typed arrays", () => {
	for (const { pgType, oid, values } of typed) {
		it(`${pgType}: a PgTypes.Parameter with the array OID ${oid}, which the driver's codec encodes`, () => {
			const param = Carriers.arrayParam(pgType, values)
			expect(PgTypes.isParameter(param)).toBe(true)
			if (!PgTypes.isParameter(param)) return
			expect(param.oid).toBe(oid)
			expect(Result.isSuccess(PgTypes.encodeParameter(param))).toBe(true)
		})
	}

	it("every typed array OID is the driver's array OID of the declared type's element", () => {
		const elements: Record<string, number> = {
			boolean: PgTypes.OID.bool,
			smallint: PgTypes.OID.int2,
			integer: PgTypes.OID.int4,
			bigint: PgTypes.OID.int8,
			real: PgTypes.OID.float4,
			"double precision": PgTypes.OID.float8,
			text: PgTypes.OID.text,
			"character varying": PgTypes.OID.varchar,
			"timestamp with time zone": PgTypes.OID.timestamptz,
			jsonb: PgTypes.OID.jsonb,
		}
		expect(Object.keys(Carriers.ELEMENT_TYPES).sort()).toEqual(Object.keys(elements).sort())
		for (const [base, type] of Object.entries(Carriers.ELEMENT_TYPES)) {
			expect(type.arrayOid, base).toBe(PgTypes.arrayOidFor(elements[base] ?? -1))
		}
	})

	it("an undefined value is a null element", () => {
		const param = Carriers.arrayParam("integer", [1, undefined])
		expect(PgTypes.isParameter(param) && param.value).toEqual([1, null])
	})

	it("a DateTime is a Date in a timestamptz array; bigint takes numbers as bigint", () => {
		const ts = Carriers.arrayParam("timestamp with time zone", [at])
		expect(PgTypes.isParameter(ts) && ts.value).toEqual([new Date(DateTime.toEpochMillis(at))])
		const big = Carriers.arrayParam("bigint", [7])
		expect(PgTypes.isParameter(big) && big.value).toEqual([7n])
	})
})

describe("Carriers.arrayParam: the text path", () => {
	it.each([
		["geometry(Point,4326)", ["SRID=4326;POINT(31.2 30)", null]],
		["geography", ["POINT(31.2 30)"]],
		["day_of_week", ["MON", "SUN"]],
		["positive_int", ["1"]],
		["numeric", ["1.50", null]],
		["date", ["2026-12-13"]],
	] as const)("%s keeps the text path: no typed parameter", (pgType, values) => {
		expect(PgTypes.isParameter(Carriers.arrayParam(pgType, values))).toBe(false)
	})

	it("a value that does not fit the declared type's codec keeps the text path for the column", () => {
		expect(PgTypes.isParameter(Carriers.arrayParam("integer", [1, "2"]))).toBe(false)
		expect(PgTypes.isParameter(Carriers.arrayParam("integer", [1, 2.5]))).toBe(false)
		expect(PgTypes.isParameter(Carriers.arrayParam("smallint", [40_000]))).toBe(false)
		expect(PgTypes.isParameter(Carriers.arrayParam("text", ["a", 1]))).toBe(false)
		expect(PgTypes.isParameter(Carriers.arrayParam("timestamp with time zone", ["2026-12-13T10:00:00Z"]))).toBe(false)
	})

	it("an array column's values keep the text path", () => {
		expect(PgTypes.isParameter(Carriers.arrayParam("text[]", [["a"]]))).toBe(false)
	})

	it("the text path binds mixed numbers as the Postgres array literal (bindableArray)", () => {
		expect(Carriers.arrayParam("numeric", [31, 31.25, null])).toBe(`{"31","31.25",NULL}`)
		expect(Carriers.arrayParam("numeric", [1, 2])).toEqual([1, 2])
		expect(Carriers.bindableArray([1, 5e9])).toBe(`{"1","5000000000"}`)
	})
})
