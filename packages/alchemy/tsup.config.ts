import { defineConfig, type Options } from "tsup"

// `alchemy`, `effect` and `causalog` are peers, so tsup leaves them external. Every entry takes Alchemy's symbols
// from the one file that imports Alchemy (`src/internal/alchemy.ts`), so the tree-shaking pass drops the imports an
// entry does not use: `./Cloudflare` imports no `@alchemy.run/aws`, `./Aws` no `@alchemy.run/cloudflare`, and each
// optional peer is needed only by the entry that uses it.
export default defineConfig((options: Options) => ({
	entry: ["./src/index.ts", "./src/Aws.ts", "./src/Cloudflare.ts"],
	tsconfig: "tsconfig.build.json",
	clean: true,
	dts: true,
	splitting: false,
	sourcemap: true,
	format: ["cjs", "esm"],
	treeshake: { moduleSideEffects: (_id: string, external: boolean) => !external },
	...options,
}))
