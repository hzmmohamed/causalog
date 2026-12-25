import { defineConfig } from "vitest/config"

import { fromSource } from "../../vitest.shared.ts"

// The tests load the workspace packages from their sources (`@causalog/source`), so the package and the test share
// one copy of projection-postgres's modules.
export default defineConfig({
	...fromSource,
	resolve: {
		dedupe: ["vitest", "@effect/vitest", "effect"],
	},
	test: {
		globals: true,
		environment: "node",
		include: ["./src/test/*.test.ts"],
	},
})
