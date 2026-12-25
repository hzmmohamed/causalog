/**
 * The projection packages' declarations: each member of a namespace names its own declaration.
 *
 * The declaration bundler (rollup-plugin-dts, inside tsup) writes `export * as Ddl from "./Ddl.js"` as a
 * `declare namespace Ddl` whose members are aliases (`declare const Ddl_DdlText: typeof DdlText`,
 * `type Ddl_Diagnostic = Diagnostic`), one kind per name. Two things then break in a package that imports the
 * namespace from another package: a name that is both a value and a type keeps only one of them (`Ddl.DdlText` is
 * no type, `Freshness.FreshnessRecord` no value), and a class reached through an alias cannot be named in the
 * importer's own declarations (TS4023), since the alias is not the class.
 *
 * {@link nameNamespaceMembers} rewrites each namespace's `export { Ddl_DdlText as DdlText }` to
 * `export { DdlText as DdlText }`: the member is the declaration itself, with every meaning it has. A member whose
 * alias is not a plain alias of one local declaration is left alone. Each package's `tsup.config.ts` calls
 * {@link nameOnExit}: the declarations are written by a worker, so the pass runs when the build's process exits.
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

/** The declarations of `text` with each namespace member re-exported from its own declaration. */
export const nameNamespaceMembers = (text: string): string => {
	const local = new Map<string, string | undefined>()
	const note = (alias: string, name: string) =>
		local.set(alias, !local.has(alias) || local.get(alias) === name ? name : undefined)
	for (const m of text.matchAll(/^type ([\w$]+)(?:<[^\n]*?>)? = ([\w$]+)(?:<[^\n]*?>)?;$/gm)) note(m[1]!, m[2]!)
	for (const m of text.matchAll(/^declare const ([\w$]+): typeof ([\w$]+);$/gm)) note(m[1]!, m[2]!)
	return text.replace(
		/^(declare namespace [\w$]+ \{\n {2}export \{ )([^}\n]*)( \};\n\})/gm,
		(_all, head: string, specifiers: string, tail: string) =>
			head +
			specifiers
				.split(", ")
				.map((specifier) => {
					const m = /^(?:type )?([\w$]+) as ([\w$]+)$/.exec(specifier)
					const name = m ? local.get(m[1]!) : undefined
					return m && name !== undefined ? `${name} as ${m[2]}` : specifier
				})
				.join(", ") +
			tail
	)
}

const declarationFiles = (dir: string): Array<string> =>
	readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
		entry.isDirectory()
			? declarationFiles(join(dir, entry.name))
			: /\.d\.c?ts$/.test(entry.name)
				? [join(dir, entry.name)]
				: []
	)

/** Runs {@link nameNamespaceMembers} over every `.d.ts` and `.d.cts` under `dist` once, when this process exits. */
export const nameOnExit = (dist: string): void => {
	let done = false
	process.on("exit", () => {
		if (done) return
		done = true
		let files: Array<string> = []
		try {
			files = declarationFiles(dist)
		} catch {
			return
		}
		for (const file of files) {
			const text = readFileSync(file, "utf8")
			const fixed = nameNamespaceMembers(text)
			if (fixed !== text) writeFileSync(file, fixed)
		}
	})
}
