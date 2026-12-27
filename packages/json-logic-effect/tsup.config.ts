import { defineConfig } from "tsup"

export default defineConfig({
	// The root, and `JsonLogic` alone: a bundler keeps only the functions an
	// `import * as JsonLogic from "json-logic-effect/JsonLogic"` calls, which
	// it cannot do through the root's namespace object.
	entry: ["src/index.ts", "src/JsonLogic.ts"],
	format: ["esm", "cjs"],
	dts: {
		compilerOptions: {
			incremental: false,
		},
	},
	// One copy of each shared module across the two entries, in both formats,
	// so an error class is the same object whichever entry threw it. `treeshake`
	// hands the CommonJS chunks to rollup, as the core's build does.
	splitting: true,
	treeshake: true,
	clean: true,
	sourcemap: true,
	tsconfig: "tsconfig.json",
})
