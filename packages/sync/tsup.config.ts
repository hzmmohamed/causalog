import { defineConfig, type Options } from "tsup"

// `causalog` stays external: sync loads the core's own modules (one class per error and
// service tag whichever package imports it). tsconfig.build.json resolves it to the core's built types.
export default defineConfig((options: Options) => ({
	entry: ["./src/index.ts", "./src/hub.ts", "./src/device.ts"],
	tsconfig: "tsconfig.build.json",
	clean: true,
	dts: false,
	splitting: true,
	sourcemap: true,
	format: ["cjs", "esm"],
	...options,
}))
