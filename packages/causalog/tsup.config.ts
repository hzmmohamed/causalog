import { readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { defineConfig, type Options } from "tsup"

/**
 * The declaration bundler (rollup-plugin-dts, inside tsup) writes `export * as Actor from "./Actor.js"` as a
 * `declare namespace Actor`. For each member it records one kind per name, and the last declaration of that name in
 * the file wins. A schema is a `declare const Digest` followed by `type Digest = typeof Digest.Type`, so the member
 * is taken for a type: the namespace gets `type Actor_Digest = Digest` and no value, and `Actor.Digest` is a type
 * only, though the module exports the schema at run time.
 *
 * This puts the value back. Each `type NS_X = X`, where the file also declares `declare const X`, gains
 * `declare const NS_X: typeof X`, and the namespace's `type NS_X as X` loses its `type` modifier, so the member
 * is the value and the type, as the module's own export is. A member that is only a type has no `declare const`,
 * so it is left alone.
 */
const restoreNamespaceValues = (text: string): string => {
	const consts = new Set([...text.matchAll(/^declare const ([\w$]+):/gm)].map((m) => m[1]!))
	const restored: Array<string> = []
	const declared = text.replace(
		/^type ([\w$]+)(<[^\n]*?>)? = ([\w$]+)(<[^\n]*?>)?;$/gm,
		(line, alias: string, _params, local: string) => {
			if (!consts.has(local) || consts.has(alias) || !text.includes(`type ${alias} as `)) return line
			restored.push(alias)
			return `${line}\ndeclare const ${alias}: typeof ${local};`
		}
	)
	return restored.reduce((out, alias) => out.replaceAll(`type ${alias} as `, `${alias} as `), declared)
}

const declarationFiles = (dir: string): Array<string> =>
	readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
		entry.isDirectory()
			? declarationFiles(join(dir, entry.name))
			: /\.d\.c?ts$/.test(entry.name)
				? [join(dir, entry.name)]
				: []
	)

// The declarations are written by a worker that takes no plugin or hook, and `onSuccess` can run before it is done,
// so the fix runs when the build's process exits, after every file is written (a watch build never exits: run
// `pnpm build` to check the declarations).
let restored = false
process.on("exit", () => {
	if (restored) return
	restored = true
	let files: Array<string> = []
	try {
		files = declarationFiles(join(import.meta.dirname, "dist"))
	} catch {
		return
	}
	for (const file of files) {
		const text = readFileSync(file, "utf8")
		const fixed = restoreNamespaceValues(text)
		if (fixed !== text) writeFileSync(file, fixed)
	}
})

export default defineConfig((options: Options) => ({
	entry: [
		"./src/index.ts",
		// The store contract (AE10): store packages and code that appends or reads directly.
		"./src/store.ts",
		"./src/memory.ts",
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
