import { defineConfig, type Options } from "tsup"

// `causalog`, `@causalog/sync`, `effect`, `vitest`, `@effect/vitest` and `fast-check` stay external: the suite runs on
// the application's own copy of the core (one class per error and service tag). tsconfig.build.json resolves
// `causalog` to the core's built types. Splitting shares the modules the entries have in common (the laws `.`,
// `./store` and `./internal` use). `./internal` is built from `src/laws/index.ts` to `dist/laws/`.
export default defineConfig((options: Options) => ({
	entry: {
		index: "./src/index.ts",
		store: "./src/store.ts",
		"laws/index": "./src/laws/index.ts",
		"sync/index": "./src/sync/index.ts",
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
