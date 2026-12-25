import { join } from "node:path"

import { defineConfig, type Options } from "tsup"

import { nameOnExit } from "../projection/dts-namespaces.ts"

// Each namespace member names its own declaration in the bundled declarations (`dts-namespaces.ts`).
nameOnExit(join(import.meta.dirname, "dist"))

// `causalog`, `effect` and the other causalog packages stay external: the projector runs on the application's own
// copy of the core (one class per error and service tag). Splitting shares the modules the entries have in common, so
// a class is the same object whichever entry it is imported from.
export default defineConfig((options: Options) => ({
	entry: {
		"index": "./src/index.ts",
		"qb/index": "./src/qb/index.ts",
		"testing": "./src/testing.ts",
		"internal/index": "./src/internal/index.ts",
	},
	tsconfig: "tsconfig.build.json",
	clean: true,
	dts: true,
	splitting: true,
	treeshake: true,
	sourcemap: true,
	// ESM only: effect-qb, which the runtime's statements reach, ships no CommonJS. A CommonJS consumer on Node 22.12
	// or later loads the ESM build with `require` (the `default` condition).
	format: ["esm"],
	...options,
}))
