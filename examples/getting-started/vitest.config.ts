import { defineConfig } from "vitest/config"

import { fromSource } from "../../vitest.shared.ts"

export default defineConfig({
	...fromSource,
	test: {
		environment: "node",
		include: ["./test/*.test.ts"],
	},
})
