/**
 * Typed array parameters against Postgres (T38): for each declared type the
 * emitter binds as a typed array, and for the text path (enums, PostGIS,
 * numeric, a value that does not fit), the values read back from
 * `unnest($1::<type>[])` are the ones sent. The placeholder keeps its explicit
 * `::type[]` cast, as the emitter writes it (`Carriers.arrayCast`).
 */
import { describe, expect, it } from "@effect/vitest"
import { PgTypes } from "@effect/sql-pg"
import { SqlClient } from "effect/sql"
import { DateTime, Effect } from "effect"

import { describePg, TestSqlLayer } from "../postgresFixtures.js"
import * as Carriers from "../../../../graph-eventstore/src/projector/Carriers.js"

const at = DateTime.makeUnsafe("2026-12-13T10:00:00.123Z")

/** Sends `values` as the column type's array parameter and reads each element back as text (`::text`). */
const roundTrip = (pgType: string, values: ReadonlyArray<unknown>) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient
		const param = Carriers.arrayParam(pgType, values)
		// In UTC, so a timestamptz reads back in UTC whatever the server's zone.
		const rows = yield* sql.withTransaction(
			Effect.andThen(
				sql.unsafe(`SET LOCAL TIME ZONE 'UTC'`),
				sql.unsafe<{ v: string | null }>(
					`SELECT r.v::text AS v FROM unnest($1::${Carriers.arrayCast(pgType)}) WITH ORDINALITY AS r(v, i) ORDER BY r.i`,
					[param]
				).withoutTransform
			)
		)
		return { typed: PgTypes.isParameter(param), read: rows.map((r) => r.v) }
	}).pipe(Effect.provide(TestSqlLayer))

const cases: ReadonlyArray<{
	readonly pgType: string
	readonly values: ReadonlyArray<unknown>
	readonly typed: boolean
	readonly read: ReadonlyArray<string | null>
}> = [
	{ pgType: "boolean", values: [true, false, null], typed: true, read: ["true", "false", null] },
	{ pgType: "smallint", values: [-32_768, 32_767, null], typed: true, read: ["-32768", "32767", null] },
	{
		pgType: "integer",
		values: [-2_147_483_648, 31, null],
		typed: true,
		read: ["-2147483648", "31", null],
	},
	{
		pgType: "bigint",
		values: [1, 5_000_000_000, 9_223_372_036_854_775_807n, null],
		typed: true,
		read: ["1", "5000000000", "9223372036854775807", null],
	},
	{ pgType: "real", values: [31, 31.25, null], typed: true, read: ["31", "31.25", null] },
	{
		pgType: "double precision",
		values: [31, 31.25, 5e9, -0.5, null],
		typed: true,
		read: ["31", "31.25", "5000000000", "-0.5", null],
	},
	{
		pgType: "text",
		values: ["a", 'quote"d \\ {b,c}', "NULL", "", null],
		typed: true,
		read: ["a", 'quote"d \\ {b,c}', "NULL", "", null],
	},
	{ pgType: "character varying", values: ["é", null], typed: true, read: ["é", null] },
	{
		pgType: "timestamp with time zone",
		values: [at, new Date(0), null],
		typed: true,
		read: ["2026-12-13 10:00:00.123+00", "1970-01-01 00:00:00+00", null],
	},
	{
		pgType: "jsonb",
		values: [{ b: 1, a: [true, null] }, "s", 2, null],
		typed: true,
		read: ['{"a": [true, null], "b": 1}', '"s"', "2", null],
	},
	// The text path.
	{
		pgType: "numeric",
		values: [31, 31.25, 5e9, null],
		typed: false,
		read: ["31", "31.25", "5000000000", null],
	},
	{ pgType: "integer", values: [1, "2", null], typed: false, read: ["1", "2", null] },
	{
		pgType: "timestamp with time zone",
		values: ["2026-12-13T10:00:00Z", null],
		typed: false,
		read: ["2026-12-13 10:00:00+00", null],
	},
	{
		pgType: "geometry(Point,4326)",
		values: ["SRID=4326;POINT(31.2 30)", null],
		typed: false,
		read: ["SRID=4326;POINT(31.2 30)", null],
	},
]

describePg("Carriers: typed array parameters on Postgres", () => {
	for (const c of cases) {
		it.effect(`${c.pgType} ${c.typed ? "typed" : "text path"}: ${JSON.stringify(c.values, (_, v) => (typeof v === "bigint" ? `${v}n` : v))}`, () =>
			Effect.gen(function* () {
				const { typed, read } = yield* roundTrip(c.pgType, c.values)
				expect(typed).toBe(c.typed)
				expect(read).toEqual(c.read)
			})
		)
	}
})

describe("Carriers: the cast stays explicit", () => {
	it("every array placeholder the unnest carrier writes carries its ::type[] cast", () => {
		const src = Carriers.source(
			[
				{ name: "a", pgType: "integer", values: [1] },
				{ name: "b", pgType: "text", values: ["x"] },
				{ name: "c", pgType: "day_of_week", values: ["MON"] },
			],
			1,
			"unnest"
		)
		expect(src.select).toContain(`unnest($1::integer[], $2::text[], $3::day_of_week[])`)
	})
})
