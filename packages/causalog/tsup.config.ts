import { join } from "node:path"

import { defineConfig, type Options } from "tsup"

import { restoreOnExit } from "../../scripts/dts-values.ts"

// A schema a namespace re-exports (`Actor.Digest`, `Deployment.Manifest`) is a value in the declarations, as at run
// time: the declaration bundler writes it as a type only (`scripts/dts-values.ts`).
restoreOnExit(join(import.meta.dirname, "dist"))

export default defineConfig((options: Options) => ({
	entry: [
		"./src/index.ts",
		// The store contract (AE10): store packages and code that appends or reads directly.
		"./src/store.ts",
		// The store author's kit (ST-5): what only a store or sync author calls.
		"./src/store-authoring.ts",
		"./src/memory.ts",
		// The sync ports (SY-1): what a store implements for sync, and what a device or hub talks through.
		"./src/sync-ports.ts",
		// The store kit of @causalog/postgres and @causalog/sqlite (T44a); not public API.
		"./src/internal/index.ts",
	],
	clean: true,
	dts: true,
	// One copy of each shared module across the entry points, in both formats,
	// so a class (an error, a service tag) is the same object whichever entry
	// it is imported from (T43). `treeshake` hands the CommonJS chunks to
	// rollup: tsup's own CJS splitting runs sucrase, which rewrites `??` around a
	// `yield*` into an arrow function (a syntax error in a generator).
	splitting: true,
	treeshake: true,
	sourcemap: true,
	format: ["cjs", "esm"],
	...options,
}))
