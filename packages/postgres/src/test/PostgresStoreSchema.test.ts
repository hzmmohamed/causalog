// Postgres.migrate / Postgres.layout (L07): the store's migration as a deploy step, without building a store.
import { expect, it } from "@effect/vitest"
import { Effect, Exit, Layer } from "effect"
import { SqlClient } from "effect/sql"

import { StoreLayoutTooNew } from "../../../causalog/src/Migrations.js"
import { layoutRegistry } from "../../../causalog/src/test/layoutContract.js"
import { Postgres } from "../index.js"
import { POSTGRES_LAYOUT_VERSION } from "../Schema.js"
import { describePg, TestSqlLayer } from "./postgresFixtures.js"

const table = "store_schema_events"
const options = Postgres.options({ tableName: table, syncQueue: true })

const clean = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient
	yield* sql.unsafe(
		`DROP TABLE IF EXISTS "${table}", "${table}_sync_status", "${table}_backlink_migrations", "${table}_devices", "${table}_aliases", "${table}_quarantine", "${table}_schema_meta" CASCADE`
	)
})

describePg("Postgres.migrate", () => {
	it.effect("reads a fresh database as layout 0, applies every step, then applies nothing", () =>
		Effect.gen(function* () {
			yield* clean
			expect(yield* Postgres.layout(options)).toEqual({ table, layout: 0, ddlHash: undefined })

			const first = yield* Postgres.migrate(options)
			expect(first.from).toBe(0)
			expect(first.layout).toBe(POSTGRES_LAYOUT_VERSION)
			expect(first.applied.map((s) => s.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
			expect(first.ddlHash).toBe(Postgres.describe(options).ddlHash)

			const second = yield* Postgres.migrate(options)
			expect(second.applied).toEqual([])
			expect(yield* Postgres.layout(options)).toEqual({
				table,
				layout: POSTGRES_LAYOUT_VERSION,
				ddlHash: Postgres.describe(options).ddlHash,
			})
		}).pipe(Effect.provide(TestSqlLayer))
	)

	it.effect("leaves a store a service opens with layout: \"check\"", () =>
		Effect.gen(function* () {
			yield* clean
			yield* Postgres.migrate(options)
			const exit = yield* Effect.exit(
				Layer.build(Postgres.layer(layoutRegistry, { ...options, layout: "check" })).pipe(Effect.scoped)
			)
			expect(Exit.isSuccess(exit)).toBe(true)
		}).pipe(Effect.provide(TestSqlLayer))
	)

	it.effect("refuses a newer recorded layout, naming both versions, before writing anything", () =>
		Effect.gen(function* () {
			yield* clean
			yield* Postgres.migrate(options)
			const sql = yield* SqlClient.SqlClient
			yield* sql.unsafe(`UPDATE "${table}_schema_meta" SET value = '${POSTGRES_LAYOUT_VERSION + 1}' WHERE key = 'layout_version'`)
			yield* sql.unsafe(`DELETE FROM "${table}_schema_meta" WHERE key = 'store_ddl_hash'`)

			const error = yield* Effect.flip(Postgres.migrate(options))
			expect(error).toBeInstanceOf(StoreLayoutTooNew)
			expect(error.message).toContain(`layout ${POSTGRES_LAYOUT_VERSION + 1}, newer than the ${POSTGRES_LAYOUT_VERSION}`)
			expect((yield* Postgres.layout(options)).ddlHash).toBeUndefined()
		}).pipe(Effect.provide(TestSqlLayer))
	)
})
