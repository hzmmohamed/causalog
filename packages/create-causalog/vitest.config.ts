import { defineConfig } from "vitest/config"

import { fromSource } from "../../vitest.shared.ts"

// dist/template holds the template's own tests: they run in a scaffolded project (scripts/create-smoke.ts), not here.
export default defineConfig({
	...fromSource,
	test: {
		environment: "node",
		include: ["./test/*.test.ts"],
	},
})
