import { defineConfig, type Options } from "tsup"

// `causalog`, `effect` and the other causalog packages stay external: the projector runs on the application's own
// copy of the core (one class per error and service tag). Splitting shares the modules the entries have in common, so
// a class is the same object whichever entry it is imported from.
export default defineConfig((options: Options) => ({
	entry: {
		"index": "./src/index.ts",
		"internal/index": "./src/internal/index.ts",
	},
	tsconfig: "tsconfig.build.json",
	clean: true,
	dts: false,
	splitting: true,
	treeshake: true,
	sourcemap: true,
	format: ["cjs", "esm"],
	...options,
}))
