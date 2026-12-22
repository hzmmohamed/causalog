/**
 * #200 (T40-4, B35): an escape is identified by the name it is declared with, not by its run function's source
 * text, which a bundler rewrites. Each escape is declared through the builder (`.escape(name, run)`), and the setup
 * hash is taken of a spec whose escapes are the built projector's: two specs that differ only in the source text of
 * one escape's run function hash the same, and renaming the escape changes the hash.
 */
import { describe, expect, it } from "@effect/vitest"
import type * as SqlClient from "effect/sql/SqlClient"
import type * as SqlError from "effect/sql/SqlError"
import { Effect, Schema as S } from "effect"

import * as Registry from "../../Registry.js"
import { Projector } from "../../projector/Builder.js"
import * as Declaration from "../../projector/Declaration.js"
import { Freshness } from "../../projector/Freshness.js"
import * as Setup from "../../projector/Setup.js"

const registry = Registry.define({
	T: {
		A: { payload: { n: S.Number }, oneFactPer: ["n"] },
	},
})

type Run = (sql: SqlClient.SqlClient) => Effect.Effect<unknown, SqlError.SqlError>

/** The setup hash of a spec whose escapes are `escapes`. */
const hashWith = (escapes: ReadonlyArray<Setup.Escape>): string =>
	Effect.runSync(
		Effect.map(Declaration.declare([]), (declaration) =>
			Setup.setupHash({ schema: "s", projectorId: "p", declaration, version: 0, escapes, migrations: [] })
		)
	)

const base = Projector.for(registry).withId("p").withName("P").withSchema("s").events(["A"]).freshness(Freshness.NEAR)

describe("#200: escapes by name", () => {
	it.fails("#200: an escape is identified by its declared name, not its source text", () => {
		/** The escapes of a projector built with one escape, `name` running `run`. */
		const escapesOf = (name: string, run: Run): ReadonlyArray<Setup.Escape> => {
			// @ts-expect-error #200: not built yet
			const built = base.escape(name, run).build()
			return built.spec.escapes ?? []
		}
		/** The names the built escapes carry: an escape is given as `{ name, run }`. */
		const namesOf = (escapes: ReadonlyArray<Setup.Escape>): ReadonlyArray<unknown> => {
			// @ts-expect-error #200: not built yet
			return escapes.map((e) => e.name)
		}

		const days: Run = (sql) => sql`CREATE TYPE day_of_week AS ENUM ('mon', 'tue')`
		const daysRewritten: Run = (sql) =>
			// The same statement, as another bundle prints it.
			sql`CREATE TYPE day_of_week   AS ENUM ('mon', 'tue') -- the days`
		const status: Run = (sql) => sql`CREATE TYPE status_enum AS ENUM ('open', 'closed')`
		const statusRewritten: Run = (sql) => sql`CREATE TYPE status_enum AS ENUM ('open',
			'closed') -- the statuses`
		expect(days.toString()).not.toBe(daysRewritten.toString())
		expect(status.toString()).not.toBe(statusRewritten.toString())

		expect(namesOf(escapesOf("day_of_week", days))).toEqual(["day_of_week"])
		expect(hashWith(escapesOf("day_of_week", days))).toBe(hashWith(escapesOf("day_of_week", daysRewritten)))
		expect(hashWith(escapesOf("weekday", days))).not.toBe(hashWith(escapesOf("day_of_week", days)))

		expect(namesOf(escapesOf("status_enum", status))).toEqual(["status_enum"])
		expect(hashWith(escapesOf("status_enum", status))).toBe(hashWith(escapesOf("status_enum", statusRewritten)))
		expect(hashWith(escapesOf("status", status))).not.toBe(hashWith(escapesOf("status_enum", status)))
	})
})
