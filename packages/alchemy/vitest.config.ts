import { defineConfig } from "vitest/config"
import type { Reporter } from "vitest/node"

import { fromSource } from "../../vitest.shared.ts"

// Without GES_PG_URL the Postgres suites skip (src/test/harness.ts); this reporter lists the files that skipped,
// after the summary.
const skippedFiles: Reporter = {
	onTestRunEnd(testModules) {
		const skipped = testModules.filter((m) => m.state() === "skipped")
		if (skipped.length === 0) return
		const reason = process.env["GES_PG_URL"] ? "" : " (GES_PG_URL is not set)"
		console.log(`\n Skipped files${reason}:`)
		for (const m of skipped) console.log(`   ↓ ${m.relativeModuleId}`)
	},
}

// The tests load the core, the Postgres store and @causalog/testing from their source: one copy of every
// module, so an error class or a service tag is the same object in the package and the test.
export default defineConfig({
	...fromSource,
	resolve: {
		dedupe: ["vitest", "@effect/vitest", "effect"],
	},
	test: {
		environment: "node",
		include: ["./src/test/*.test.ts"],
		fileParallelism: false,
		reporters: ["default", skippedFiles],
	},
})
