import { defineConfig, type Options } from "tsup"

// Two entries: `.` (the port's types and the limits, loaded by a Worker) and `./testing` (the Node shim over
// `node:sqlite`). Splitting shares the limits between them, so the main entry's bundle never holds the shim.
export default defineConfig((options: Options) => ({
	entry: {
		index: "./src/index.ts",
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
