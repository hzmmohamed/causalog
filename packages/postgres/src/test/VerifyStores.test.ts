/**
 * `Verify.stores` and `Verify.model`'s `stores` on `Postgres.layerTest` (#372), inside the Postgres test client
 * (`GES_PG_URL`; skipped and listed otherwise). A file of their own, beside the store laws (`StoreLaws.test.ts`), so
 * the two run in parallel: each takes about a minute.
 */
import { expect, it } from "@effect/vitest"
import { Effect } from "effect"

import { Postgres } from "../index.js"
import { describePg, TestSqlLayer } from "./postgresFixtures.js"
import { Verify } from "@causalog/testing"
import { Library, probeSetup, setup } from "../../../testing/src/test/libraryModel.js"

import type { Report } from "@causalog/testing/internal"

// ============================================================================
// #372 (API G9a): Verify.stores on this store's layerTest, inside the Postgres test client (GES_PG_URL)
// ============================================================================

/** Until #372 builds Verify.stores, the call is `any`: typed here, so the test's requirements stay `never`. */
const runStores = (effect: Effect.Effect<{ readonly summary: Report.Summary }, unknown>) => effect

describePg("Verify.stores (#372)", () => {
	it.effect(
		"#372: Postgres: Verify.stores runs the store laws on Postgres.layerTest",
		() =>
			Effect.gen(function* () {
				const passed = yield* runStores(Verify.stores(Library, [Postgres.layerTest({ tableName: "verify_stores_events" })], { histories: 4, maxEvents: 6 }).pipe(Effect.provide(TestSqlLayer)))
				expect(passed.summary.passed).toBe(true)
				expect(passed.summary.lines.filter((line) => line.section === "Checked" && line.detail.includes("idempotence"))).toHaveLength(1)
			}),
		180_000
	)
})

describePg("Verify.model's stores (#372)", () => {
	it.effect(
		"Verify.model takes Postgres.layerTest in stores, and needs what it needs",
		() =>
			Effect.gen(function* () {
				// The stores' requirement (a PgClient) is the check's: it compiles, and runs once provided.
				const result = yield* Verify.model(Library, {
					setup,
					footprintSetup: probeSetup,
					budget: Verify.budget.small,
					seed: 1,
					stores: [Postgres.layerTest({ tableName: "verify_model_events" })],
				}).pipe(Effect.provide(TestSqlLayer))
				expect(result.report.header).toContain("stores Postgres (verify_model_events)")
				expect(result.summary.passed).toBe(true)
			}),
		120_000
	)
})
