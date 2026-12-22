import { defineConfig } from "vitest/config"

import { fromSource } from "../../vitest.shared.ts"

// The tests load the core from its source, as the store packages' tests do: one copy of every core module,
// so a class or a service tag is the same object in the suite, the store and the test. The modules the core's
// entries do not export reach the suite through `src/internal/coreSource.ts`, by relative path.
export default defineConfig({
	...fromSource,
	resolve: {
		dedupe: ["vitest", "@effect/vitest", "effect"],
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
