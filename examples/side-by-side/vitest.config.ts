import { defineConfig } from "vitest/config"

import { fromSource } from "../../vitest.shared.ts"

// @causalog/testing is read from its source, and it loads the core from source too (as the store
// packages' tests do). So the examples load the core from source as well: one copy of every core module, so a
// service tag is the same object in the model, the store and `Verify`. `tsconfig.json`'s `paths` say the same.
export default defineConfig({
	...fromSource,
	resolve: {
		dedupe: ["vitest", "@effect/vitest", "effect"],
	},
	test: {
		environment: "node",
		include: ["./alchemy/*.test.ts", "./causalog/*.test.ts"],
	},
})
