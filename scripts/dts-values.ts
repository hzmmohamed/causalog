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
 * The bundler loses the other direction too. An entry's `export type * as Rule from "./Rule.js"` names the
 * module's types only, but the bundler writes one namespace per module, values included (another module imports it
 * as a value), and re-exports it from the entry without `type`: `export { a2 as Rule }`, so `Rule.always` would
 * compile against the published declarations and be `undefined` at run time. {@link markTypeOnlyNamespaces} puts
 * the `type` back on each name the entry's source re-exports with `export type * as`, and only on those.
 *
 * The declarations are written by a worker that takes no plugin or hook, and tsup's `onSuccess` can run before it
 * is done, so a package's `tsup.config.ts` calls {@link restoreOnExit}: the pass runs when the build's process
 * exits, after every file is written (a watch build never exits: run `pnpm build` to check the declarations).
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, relative } from "node:path"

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

/** The names `source` (an entry's TypeScript) re-exports as type-only namespaces: `export type * as Name from "…"`. */
export const typeOnlyNamespacesOf = (source: string): ReadonlyArray<string> =>
	[...source.matchAll(/^export type \* as ([\w$]+) from /gm)].map((m) => m[1]!)

/**
 * The declarations of an entry with each of `names` re-exported as a type: in every `export { … }` list, an
 * element `Name` or `local as Name` without `type` gains it. Nothing else changes.
 */
export const markTypeOnlyNamespaces = (text: string, names: ReadonlyArray<string>): string => {
	if (names.length === 0) return text
	const typeOnly = new Set(names)
	return text.replace(/^export \{([^}]*)\}/gm, (list, body: string) => {
		let changed = false
		const elements = body.split(",").map((element) => {
			const m = /^(\s*)(?:([\w$]+) as )?([\w$]+)(\s*)$/.exec(element)
			if (m === null || !typeOnly.has(m[3]!)) return element
			changed = true
			return `${m[1]}type ${element.slice(m[1]!.length)}`
		})
		return changed ? `export {${elements.join(",")}}` : list
	})
}

/**
 * A shared chunk's declarations, not an entry's: the bundler names a chunk `<name>-<hash>.d.ts`, the hash eight
 * characters of base64url with at least one capital, digit or `_` (`Rule-BRcl4lC_.d.ts`, `FilterMatch-C8fF6-I_.d.cts`).
 */
const isChunk = (file: string): boolean => {
	const hash = /-([\w-]{8})\.d\.c?ts$/.exec(file)?.[1]
	return hash !== undefined && /[A-Z0-9_]/.test(hash)
}

/**
 * The source of the entry a declaration file under `dist` was built from: `dist/index.d.ts` from `src/index.ts`,
 * `dist/internal/index.d.cts` from `src/internal/index.ts`; undefined for a shared chunk. Throws, naming the
 * entry, when an entry's source is not at that path: its type-only namespaces would otherwise go unmarked.
 */
const entrySourceOf = (dist: string, file: string): string | undefined => {
	if (isChunk(file)) return undefined
	const entry = relative(dist, file).replace(/\.d\.c?ts$/, "")
	const source = join(dirname(dist), "src", `${entry}.ts`)
	if (!existsSync(source))
		throw new Error(`dts-values: the entry ${entry} (${relative(dirname(dist), file)}) has no source at ${relative(dirname(dist), source)}`)
	return source
}

const declarationFiles = (dir: string): Array<string> =>
	readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
		entry.isDirectory()
			? declarationFiles(join(dir, entry.name))
			: /\.d\.c?ts$/.test(entry.name)
				? [join(dir, entry.name)]
				: []
	)

/**
 * Runs {@link restoreNamespaceValues} over every `.d.ts` and `.d.cts` under `dist`, and
 * {@link markTypeOnlyNamespaces} over each entry's, rewriting the ones they change.
 */
export const restoreDeclarationValues = (dist: string): void => {
	let files: Array<string> = []
	try {
		files = declarationFiles(dist)
	} catch {
		return
	}
	for (const file of files) {
		const text = readFileSync(file, "utf8")
		const source = entrySourceOf(dist, file)
		const restored = restoreNamespaceValues(text)
		const fixed =
			source === undefined ? restored : markTypeOnlyNamespaces(restored, typeOnlyNamespacesOf(readFileSync(source, "utf8")))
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
