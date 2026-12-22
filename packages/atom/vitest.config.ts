import { defineConfig } from "vitest/config"

import { fromSource } from "../../vitest.shared.ts"

export default defineConfig({
	...fromSource,
	test: {
		globals: true,
		environment: "node",
		include: ["./src/test/*.test.ts"],
		exclude: ["./src/test/*.test.types.ts"],
	},
})
