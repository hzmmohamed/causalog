import { fileURLToPath } from "node:url"
import { defineConfig } from "vitest/config"

// The tests load the core from its source, as the store packages' tests do: one copy of every core module,
// so a class or a service tag is the same object in the suite, the store and the test. The modules the core's
// entries do not export reach the suite through `src/internal/coreSource.ts`, by relative path.
export default defineConfig({
	resolve: {
		dedupe: ["vitest", "@effect/vitest", "effect"],
		alias: [
			{ find: /^causalog$/, replacement: fileURLToPath(new URL("../causalog/src/index.ts", import.meta.url)) },
			{ find: /^causalog\/internal$/, replacement: fileURLToPath(new URL("../causalog/src/internal/index.ts", import.meta.url)) },
			{ find: /^causalog\/sync-ports$/, replacement: fileURLToPath(new URL("../causalog/src/sync-ports.ts", import.meta.url)) },
			{ find: /^causalog\/store$/, replacement: fileURLToPath(new URL("../causalog/src/store.ts", import.meta.url)) },
			{ find: /^causalog\/memory$/, replacement: fileURLToPath(new URL("../causalog/src/memory.ts", import.meta.url)) },
			{ find: /^@causalog\/sync$/, replacement: fileURLToPath(new URL("../sync/src/index.ts", import.meta.url)) },
			{ find: /^@causalog\/sync\/hub$/, replacement: fileURLToPath(new URL("../sync/src/hub.ts", import.meta.url)) },
			{ find: /^@causalog\/sync\/device$/, replacement: fileURLToPath(new URL("../sync/src/device.ts", import.meta.url)) },
		],
	},
	test: {
		globals: true,
		environment: "node",
		include: ["./src/test/*.test.ts", "./src/laws/*.test.ts", "./src/sync/*.test.ts"],
		fileParallelism: false,
		// Verify.model checks a whole model, about 2.5 s a call on CI's runner; the lock test makes five. vitest's
		// default 5 s leaves no room when the root `pnpm test` runs four packages at a time.
		testTimeout: 15_000,
	},
})
