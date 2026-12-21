import { fileURLToPath } from "node:url"
import { defineConfig } from "vitest/config"
import type { Reporter } from "vitest/node"

// Without GES_PG_URL the Postgres suites skip (src/test/postgresFixtures.ts in @causalog/postgres);
// this reporter lists the files that skipped, after the summary.
const skippedFiles: Reporter = {
	onTestRunEnd(testModules) {
		const skipped = testModules.filter((m) => m.state() === "skipped")
		if (skipped.length === 0) return
		const reason = process.env["GES_PG_URL"] ? "" : " (GES_PG_URL is not set)"
		console.log(`\n Skipped files${reason}:`)
		for (const m of skipped) console.log(`   ↓ ${m.relativeModuleId}`)
	},
}

// The tests load the core and @causalog/testing (the conformance suite, the differential test, the laws)
// from their source, like the core's test fixtures they import by relative path (`../causalog/src/test/`):
// one copy of every core module, so a class or a service tag is the same object in the store and the test.
export default defineConfig({
	resolve: {
		// The core's test files import these from its own node_modules, where pnpm may link another peer
		// variant (one vitest runner per run, one effect).
		dedupe: ["vitest", "@effect/vitest", "effect"],
		alias: [
			{ find: /^causalog$/, replacement: fileURLToPath(new URL("../causalog/src/index.ts", import.meta.url)) },
			{ find: /^causalog\/internal$/, replacement: fileURLToPath(new URL("../causalog/src/internal/index.ts", import.meta.url)) },
			{ find: /^causalog\/sync-ports$/, replacement: fileURLToPath(new URL("../causalog/src/sync-ports.ts", import.meta.url)) },
			{ find: /^causalog\/store$/, replacement: fileURLToPath(new URL("../causalog/src/store.ts", import.meta.url)) },
			{ find: /^causalog\/memory$/, replacement: fileURLToPath(new URL("../causalog/src/memory.ts", import.meta.url)) },
			{ find: /^@causalog\/testing$/, replacement: fileURLToPath(new URL("../testing/src/index.ts", import.meta.url)) },
			{ find: /^@causalog\/testing\/store$/, replacement: fileURLToPath(new URL("../testing/src/store.ts", import.meta.url)) },
			{ find: /^@causalog\/testing\/internal$/, replacement: fileURLToPath(new URL("../testing/src/laws/index.ts", import.meta.url)) },
			// The company example (Warm.pg.test.ts) imports the Api; one core under it too.
			{ find: /^@causalog\/api$/, replacement: fileURLToPath(new URL("../api/src/index.ts", import.meta.url)) },
			{ find: /^@causalog\/sqlite$/, replacement: fileURLToPath(new URL("../sqlite/src/index.ts", import.meta.url)) },
		],
	},
	test: {
		globals: true,
		environment: "node",
		include: ["./src/test/*.test.ts", "./src/test/projector/*.test.ts"],
		exclude: ["./src/test/*.test.types.ts", "./src/test/projector/*.test.types.ts"],
		// Each file has a database of its own (fileDatabase.setup.ts), so the files run in parallel;
		// globalSetup tags the run and drops its databases after it.
		fileParallelism: true,
		// On CI, two workers: CI's criteria job runs this suite beside other packages' on a four-core runner,
		// and one worker per core starved their tests past their timeouts.
		...(process.env["CI"] ? { maxWorkers: 2 } : {}),
		globalSetup: ["./src/test/globalSetup.ts"],
		setupFiles: ["./src/test/fileDatabase.setup.ts"],
		reporters: ["default", skippedFiles],
	},
})
