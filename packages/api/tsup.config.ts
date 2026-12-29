import { readFileSync } from "node:fs"
import { defineConfig, type Options } from "tsup"

const { version } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as { version: string }
const define = { __CAUSALOG_API_VERSION__: JSON.stringify(version) }

export default defineConfig((options: Options) => [
	{
		// `cli` is its own entry so that `@causalog/api` does not load `effect/cli`.
		entry: { index: "./src/index.ts", cli: "./src/cli.ts" },
		clean: false,
		dts: false,
		splitting: false,
		sourcemap: true,
		format: ["cjs", "esm"],
		define,
		...options,
	},
	{
		// The `causalog` bin (ESM: it awaits at the top level).
		entry: { bin: "./src/cli/bin.ts" },
		clean: false,
		dts: false,
		splitting: false,
		sourcemap: true,
		format: ["esm"],
		define,
		...options,
	},
])
