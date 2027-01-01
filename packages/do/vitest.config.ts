import { defineConfig } from "vitest/config"

import { fromSource } from "../../vitest.shared.ts"

export default defineConfig({
	...fromSource,
	resolve: {
		// Tests load the core, @causalog/sqlite and @causalog/testing from source: one vitest runner and one effect
		// per run, so a service tag is the same object in the store and the test.
		dedupe: ["vitest", "@effect/vitest", "effect"],
	},
	test: {
		globals: true,
		environment: "node",
		include: ["./src/test/*.test.ts"],
	},
})
