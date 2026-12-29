import { defineConfig, type Options } from "tsup"

// `alchemy`, `effect` and `causalog` are peers, so tsup leaves them external. Every entry takes Alchemy's symbols
// from the one file that imports Alchemy (`src/internal/alchemy.ts`), so the tree-shaking pass drops the imports an
// entry does not use: `./Cloudflare` imports no `@alchemy.run/aws`, `./Aws` no `@alchemy.run/cloudflare`, and each
// optional peer is needed only by the entry that uses it. The rule drops an unused import of any external, so it
// relies on every external this package imports declaring `sideEffects: false` (alchemy, @alchemy.run/*, causalog,
// @causalog/*, effect do): an external that registers something on import must be imported for its value here.
export default defineConfig((options: Options) => ({
	entry: ["./src/index.ts", "./src/Aws.ts", "./src/Cloudflare.ts"],
	tsconfig: "tsconfig.build.json",
	clean: true,
	dts: false,
	splitting: false,
	sourcemap: true,
	format: ["cjs", "esm"],
	treeshake: { moduleSideEffects: (_id: string, external: boolean) => !external },
	...options,
}))
