import { defineConfig } from "vitest/config"
import type { Reporter } from "vitest/node"

import { fromSource } from "../../vitest.shared.ts"

// Without GES_PG_URL the Postgres suites skip (`enabled()` in @causalog/projection-postgres/testing, and
// src/test/postgresFixtures.ts in @causalog/postgres); this reporter lists the files that skipped, after the summary.
const skippedFiles: Reporter = {
	onTestRunEnd(testModules) {
		const skipped = testModules.filter((m) => m.state() === "skipped")
		if (skipped.length === 0) return
		const reason = process.env["GES_PG_URL"] ? "" : " (GES_PG_URL is not set)"
		console.log(`\n Skipped files${reason}:`)
		for (const m of skipped) console.log(`   ↓ ${m.relativeModuleId}`)
	},
}

// The tests load the core, @causalog/postgres's test fixtures and @causalog/testing from their source, by relative
// path: one copy of every core module, so a class or a service tag is the same object in the package and the test.
export default defineConfig({
	...fromSource,
	resolve: {
		// The core's test files import these from its own node_modules, where pnpm may link another peer
		// variant (one vitest runner per run, one effect).
		dedupe: ["vitest", "@effect/vitest", "effect"],
	},
	test: {
		globals: true,
		environment: "node",
		include: ["./src/test/*.test.ts"],
		exclude: ["./src/test/*.test.types.ts"],
		// Each file has a database of its own (@causalog/postgres's fileDatabase.setup.ts), so the files run in
		// parallel; its globalSetup tags the run and drops its databases after it.
		fileParallelism: true,
		// On CI, two workers, as in @causalog/postgres: the suites run beside other packages' on a four-core runner.
		...(process.env["CI"] ? { maxWorkers: 2 } : {}),
		globalSetup: ["../postgres/src/test/globalSetup.ts"],
		setupFiles: ["../postgres/src/test/fileDatabase.setup.ts"],
		reporters: ["default", skippedFiles],
	},
})
