/**
 * dts-values: a schema a namespace re-exports is a value in the published declarations, as it is at run time.
 *
 * The declaration bundler (rollup-plugin-dts, inside tsup) writes `export * as Actor from "./Actor.js"` as a
 * `declare namespace Actor`. For each member it records one kind per name, and the last declaration of that name in
 * the file wins. A schema is a `declare const Digest` followed by `type Digest = typeof Digest.Type`, so the member
 * is taken for a type: the namespace gets `type Actor_Digest = Digest`, exported as `type Actor_Digest as Digest`,
 * and no value, so `Actor.Digest` is a type only though the module exports the schema at run time.
 *
 * {@link restoreNamespaceValues} puts the value back: each `type NS_X = X`, where the file also declares
 * `declare const X`, gains `declare const NS_X: typeof X`, and the namespace's `type NS_X as X` loses its `type`
 * modifier. A member that is only a type has no `declare const`, so it is left alone.
 *
 * The declarations are written by a worker that takes no plugin or hook, and tsup's `onSuccess` can run before it
 * is done, so a package's `tsup.config.ts` calls {@link restoreOnExit}: the pass runs when the build's process
 * exits, after every file is written (a watch build never exits: run `pnpm build` to check the declarations).
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

/** The declarations of `text` with every type-only namespace member that has a value restored to both. */
export const restoreNamespaceValues = (text: string): string => {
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

/** Runs {@link restoreNamespaceValues} over every `.d.ts` and `.d.cts` under `dist`, rewriting the ones it changes. */
export const restoreDeclarationValues = (dist: string): void => {
	let files: Array<string> = []
	try {
		files = declarationFiles(dist)
	} catch {
		return
	}
	for (const file of files) {
		const text = readFileSync(file, "utf8")
		const fixed = restoreNamespaceValues(text)
		if (fixed !== text) writeFileSync(file, fixed)
	}
}

/** Restores the values under `dist` once, when this process exits (after tsup's declaration worker is done). */
export const restoreOnExit = (dist: string): void => {
	let done = false
	process.on("exit", () => {
		if (done) return
		done = true
		restoreDeclarationValues(dist)
	})
}
