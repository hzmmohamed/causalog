/**
 * #200 (T40-4, B35): an escape is identified by the name it is declared with, not by its run function's source
 * text, which a bundler rewrites. Two setup specs that differ only in the source text of one escape's run function
 * hash the same; renaming the escape changes the hash.
 */
import { describe, expect, it } from "@effect/vitest"
import * as SqlClient from "effect/sql/SqlClient"
import { Effect } from "effect"

import * as Declaration from "../../projector/Declaration.js"
import * as Setup from "../../projector/Setup.js"

type Run = (sql: SqlClient.SqlClient) => Effect.Effect<unknown, unknown>

/** The setup hash of a spec whose one escape is `escape`. */
const hashWith = (escape: Setup.Escape): string =>
	Effect.runSync(
		Effect.map(Declaration.declare([]), (declaration) =>
			Setup.setupHash({ schema: "s", projectorId: "p", declaration, version: 0, escapes: [escape], migrations: [] })
		)
	)

describe("#200: escapes by name", () => {
	it.fails("#200: an escape is identified by its declared name, not its source text", () => {
		/** An escape as the builder makes one: `run` given the client, in the setup's transaction. */
		const escape = (name: string, run: Run): Setup.Escape => {
			// @ts-expect-error #200: not built yet
			const made: Setup.Escape = { name, run: Effect.asVoid(Effect.orDie(Effect.flatMap(SqlClient.SqlClient, run))) }
			return made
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

		expect(hashWith(escape("day_of_week", days))).toBe(hashWith(escape("day_of_week", daysRewritten)))
		expect(hashWith(escape("weekday", days))).not.toBe(hashWith(escape("day_of_week", days)))

		expect(hashWith(escape("status_enum", status))).toBe(hashWith(escape("status_enum", statusRewritten)))
		expect(hashWith(escape("status", status))).not.toBe(hashWith(escape("status_enum", status)))
	})
})
