import { defineConfig, type Options } from "tsup"

// Three entries: `.` (the port's types and the limits, loaded by a Worker), `./sync` (the sync hub on the unit,
// over `@causalog/sync`) and `./testing` (the Node shim over `node:sqlite`). Splitting shares the limits between them, so
// the main entry's bundle never holds the shim.
export default defineConfig((options: Options) => ({
	entry: {
		index: "./src/index.ts",
		sync: "./src/sync.ts",
		testing: "./src/testing.ts",
	},
	tsconfig: "tsconfig.build.json",
	clean: true,
	dts: false,
	splitting: true,
	treeshake: true,
	sourcemap: true,
	// `node:sqlite` has no bare name: tsup would strip the prefix and the shim would import a package `sqlite`.
	removeNodeProtocol: false,
	format: ["cjs", "esm"],
	...options,
}))
