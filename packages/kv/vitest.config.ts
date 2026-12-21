import { fileURLToPath } from "node:url"
import { defineConfig } from "vitest/config"

// The tests load the core, @causalog/testing (the conformance suite, the differential test, the laws) and @causalog/sync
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
			{ find: /^@causalog\/testing\/sync$/, replacement: fileURLToPath(new URL("../testing/src/sync/index.ts", import.meta.url)) },
			{ find: /^@causalog\/sync$/, replacement: fileURLToPath(new URL("../sync/src/index.ts", import.meta.url)) },
			{ find: /^@causalog\/sync\/hub$/, replacement: fileURLToPath(new URL("../sync/src/hub.ts", import.meta.url)) },
			{ find: /^@causalog\/sync\/device$/, replacement: fileURLToPath(new URL("../sync/src/device.ts", import.meta.url)) },
		],
	},
	test: {
		globals: true,
		environment: "node",
		include: ["./src/test/*.test.ts"],
		exclude: ["./src/test/*.test.types.ts"],
	},
})
