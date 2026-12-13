import { defineConfig } from "vitest/config"

// dist/template holds the template's own tests: they run in a scaffolded project (scripts/create-smoke.ts), not here.
export default defineConfig({
	test: {
		environment: "node",
		include: ["./test/*.test.ts"],
	},
})
