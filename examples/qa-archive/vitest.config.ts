import { defineConfig } from "vitest/config"

import { fromSource } from "../../vitest.shared.ts"

export default defineConfig({
	...fromSource,
	test: {
		environment: "node",
		include: ["./test/*.test.ts"],
		// One `alchemy dev` at a time: it binds the Worker's port. The stores' files are per test, under a temp dir.
		fileParallelism: false,
	},
})
