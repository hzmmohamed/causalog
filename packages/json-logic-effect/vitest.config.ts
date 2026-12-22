import { defineConfig } from "vitest/config"

import { fromSource } from "../../vitest.shared.ts"

export default defineConfig({
	...fromSource,
	test: {
		globals: true,
		environment: "node",
		include: ["src/**/*.test.ts"],
		coverage: {
			provider: "v8",
			reporter: ["text", "json", "html"],
			exclude: ["node_modules/", "dist/", "**/*.config.ts", "**/__tests__/fixtures.ts"],
		},
	},
})
