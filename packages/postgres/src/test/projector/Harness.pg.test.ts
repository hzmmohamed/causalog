/**
 * #200 (T40-6): the SQL harness connects where its caller says. `ProjectorTesting.layerFor(url)` connects to the
 * database `url` names, and `ProjectorTesting.layer` stays `layerFor` of `GES_PG_URL`, read when it is built. The
 * harness's source names no deployment and no password, and reads `GES_PG_URL` through `Config` only inside
 * `layer`'s own definition.
 */
import { readFileSync } from "node:fs"

import { expect, it } from "@effect/vitest"
import { SqlClient } from "effect/sql"
import { Effect, Layer } from "effect"

import { describePg, fileDatabase, pgUrl } from "../postgresFixtures.js"
import * as ProjectorTesting from "../../../../causalog/src/projector/testing.js"

const TESTING = new URL("../../../../causalog/src/projector/testing.ts", import.meta.url)

/** The database a client of `layer` is connected to. */
const currentDatabase = (layer: Layer.Layer<SqlClient.SqlClient, unknown>) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		sql<{ name: string }>`SELECT current_database() AS name`.pipe(Effect.map((rows) => rows[0]?.name))
	).pipe(Effect.provide(layer))

/** `text` without `layer`'s own definition: from `export const layer` to the first blank line after it. */
const outsideLayer = (text: string): string => {
	const start = text.search(/^export const layer\b/m)
	if (start === -1) return text
	const end = text.indexOf("\n\n", start)
	return text.slice(0, start) + (end === -1 ? "" : text.slice(end))
}

describePg("#200 the SQL harness's connection", () => {
	it.effect.fails(
		"#200: the SQL harness connects where its caller says",
		() =>
			Effect.gen(function* () {
				const source = readFileSync(TESTING, "utf8")
				expect(source).not.toMatch(/routelab|password/i)
				expect(outsideLayer(source)).not.toMatch(/Config\.[A-Za-z]+\(\s*["'`]GES_PG_URL["'`]/)

				const url = pgUrl!
				const server = new URL(url)
				server.pathname = "/postgres"

				expect(yield* currentDatabase(ProjectorTesting.layer)).toBe(fileDatabase)
				// @ts-expect-error #200: not built yet
				const own = ProjectorTesting.layerFor(url)
				expect(yield* currentDatabase(own)).toBe(fileDatabase)
				// @ts-expect-error #200: not built yet
				const postgres = ProjectorTesting.layerFor(server.href)
				expect(yield* currentDatabase(postgres)).toBe("postgres")
			}),
		30_000
	)
})
