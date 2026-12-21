import { fileURLToPath } from "node:url"
import { defineConfig } from "vitest/config"
import type { Reporter } from "vitest/node"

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

const source = (path: string) => fileURLToPath(new URL(path, import.meta.url))

// The tests load the core, the Postgres store and @causalog/testing from their source: one copy of every
// module, so an error class or a service tag is the same object in the package and the test.
export default defineConfig({
	resolve: {
		dedupe: ["vitest", "@effect/vitest", "effect"],
		alias: [
			{ find: /^causalog$/, replacement: source("../causalog/src/index.ts") },
			{ find: /^causalog\/internal$/, replacement: source("../causalog/src/internal/index.ts") },
			{ find: /^causalog\/sync-ports$/, replacement: source("../causalog/src/sync-ports.ts") },
			{ find: /^causalog\/store$/, replacement: source("../causalog/src/store.ts") },
			{ find: /^causalog\/memory$/, replacement: source("../causalog/src/memory.ts") },
			{ find: /^@causalog\/api$/, replacement: source("../api/src/index.ts") },
			{ find: /^@causalog\/postgres$/, replacement: source("../postgres/src/index.ts") },
			{ find: /^@causalog\/testing$/, replacement: source("../testing/src/index.ts") },
			{ find: /^@causalog\/testing\/store$/, replacement: source("../testing/src/store.ts") },
			{ find: /^@causalog\/testing\/internal$/, replacement: source("../testing/src/laws/index.ts") },
		],
	},
	test: {
		environment: "node",
		include: ["./src/test/*.test.ts"],
		fileParallelism: false,
		reporters: ["default", skippedFiles],
	},
})
