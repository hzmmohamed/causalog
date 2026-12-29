/**
 * dts-values: the published declarations of a package, one file per source module, under the names the source
 * gives them.
 *
 *   node ../../scripts/dts-values.ts      (in a package's directory, after tsup has written the JavaScript)
 *
 * Each package's build bundles its JavaScript with tsup (`dts: false`) and then runs this step. It emits the
 * declarations of `src` with tsgo (`tsconfig.build.json`, the tests left out) into `dist`, beside the JavaScript:
 * `src/Model.ts` gives `dist/Model.d.ts`, `src/internal/index.ts` gives `dist/internal/index.d.ts`. Nothing is
 * bundled, so a namespace re-export stays as written (`export * as Actor`, `export type * as Rule`), each type keeps
 * its own name and file, and each declaration keeps its JSDoc comment.
 *
 * Each `.d.ts` of a package that publishes CommonJS gets a twin, `.d.cts`, whose relative imports name `.cjs` files, for the `require`
 * condition of `exports`: a CommonJS consumer under `node16` cannot import an ESM declaration file (TS1479). Only the
 * module specifiers of the code are renamed, found by parsing the file: a JSDoc example that imports `./library.js`
 * keeps its text, so a hover over a `.d.cts` shows the same example as over the `.d.ts`.
 *
 * The package's `exports` publish the files under `<package>/types/<Module>`, types only, so a user's own
 * declarations can name a type of a module no entry exports (`import("causalog/types/Command").Make`).
 */
import { spawnSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"

/** A relative module specifier of a declaration file: its text, and where the text sits (inside the quotes). */
export interface Specifier {
	readonly text: string
	readonly start: number
	readonly end: number
}

/**
 * The relative module specifiers of a declaration file's code, in the order they appear: those of `import` and
 * `export … from` declarations, `import x = require("…")`, `import("…")` types and `declare module "…"`. The file is
 * parsed, so a specifier inside a comment (a JSDoc example) or a string is not one.
 */
export const relativeSpecifiers = (text: string): Array<Specifier> => {
	const file = ts.createSourceFile("declarations.d.ts", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
	const found: Array<Specifier> = []
	const add = (node: ts.Node | undefined) => {
		if (node === undefined || !ts.isStringLiteralLike(node) || !/^\.\.?\//.test(node.text)) return
		found.push({ text: node.text, start: node.getStart(file) + 1, end: node.getEnd() - 1 })
	}
	const visit = (node: ts.Node): void => {
		if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) add(node.moduleSpecifier)
		else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference))
			add(node.moduleReference.expression)
		else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) add(node.argument.literal)
		else if (ts.isModuleDeclaration(node)) add(node.name)
		ts.forEachChild(node, visit)
	}
	visit(file)
	return found
}

/**
 * A `.d.ts` file's text with every relative module specifier of its code named as its CommonJS twin: `"./Model.js"`
 * becomes `"./Model.cjs"`. Comments are left as they are.
 */
export const commonJsTwin = (text: string): string =>
	relativeSpecifiers(text)
		.filter((s) => s.text.endsWith(".js"))
		.reduceRight((out, s) => `${out.slice(0, s.end - 3)}.cjs${out.slice(s.end)}`, text)

/** Every file under `dir` whose name ends with `suffix`, as paths relative to `dir`. */
const filesUnder = (dir: string, suffix: string): Array<string> =>
	(readdirSync(dir, { recursive: true, encoding: "utf8" }) as Array<string>).filter((f) => f.endsWith(suffix))

/**
 * What is wrong with the CommonJS declarations of each published package under `packagesDir` (nothing, when they are
 * right): a package that publishes `.d.cts` files has a twin of every `.d.ts` under `dist`, and every relative module
 * specifier of a twin's code names a `.cjs` file whose `.d.cts` is there (a `.js` one would reach the ESM tree,
 * which a consumer with `skipLibCheck` never notices); a package published as ESM only ships no `.d.cts`. Comments
 * are not code: a JSDoc example may import `./library.js`.
 */
export const commonJsDeclarationProblems = (packagesDir: string): Array<string> => {
	const problems: Array<string> = []
	for (const dir of readdirSync(packagesDir)) {
		const dist = join(packagesDir, dir, "dist")
		const manifest = join(packagesDir, dir, "package.json")
		if (!existsSync(dist) || !existsSync(manifest)) continue
		const pkg = JSON.parse(readFileSync(manifest, "utf8")) as { name: string; private?: boolean; exports?: unknown }
		if (pkg.private === true || pkg.exports === undefined) continue
		const twins = filesUnder(dist, ".d.cts")
		if (!JSON.stringify(pkg.exports).includes(".d.cts")) {
			if (twins.length > 0) problems.push(`${pkg.name}: published as ESM only, yet its dist holds ${twins.length} .d.cts file(s) (${twins[0]})`)
			continue
		}
		for (const file of filesUnder(dist, ".d.ts"))
			if (!existsSync(join(dist, file.replace(/\.d\.ts$/, ".d.cts")))) problems.push(`${pkg.name}: dist/${file} has no .d.cts twin`)
		for (const file of twins) {
			for (const { text: specifier } of relativeSpecifiers(readFileSync(join(dist, file), "utf8"))) {
				if (!specifier.endsWith(".cjs")) {
					problems.push(`${pkg.name}: dist/${file} imports "${specifier}", not a .cjs file`)
					continue
				}
				const target = join(dist, dirname(file), specifier.replace(/\.cjs$/, ".d.cts"))
				if (!existsSync(target)) problems.push(`${pkg.name}: dist/${file} imports "${specifier}", which has no .d.cts`)
			}
		}
	}
	return problems
}

const declarationFiles = (dir: string): Array<string> =>
	readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
		entry.isDirectory() ? declarationFiles(join(dir, entry.name)) : entry.name.endsWith(".d.ts") ? [join(dir, entry.name)] : []
	)

/** Emits the declarations of the package in `pkgDir` into its `dist`, with their CommonJS twins. */
export const emitDeclarations = (pkgDir: string): void => {
	const root = join(import.meta.dirname, "..")
	const project = ["tsconfig.build.json", "tsconfig.json"].map((f) => join(pkgDir, f)).find((f) => existsSync(f))
	if (project === undefined) throw new Error(`dts-values: ${relative(root, pkgDir)} has no tsconfig`)
	const dist = join(pkgDir, "dist")
	const started = Date.now()
	const run = spawnSync(
		join(root, "node_modules", ".bin", "tsgo"),
		[
			...["-p", project],
			...["--noEmit", "false", "--declaration", "--emitDeclarationOnly"],
			...["--declarationMap", "false", "--sourceMap", "false", "--incremental", "false"],
			...["--rootDir", join(pkgDir, "src"), "--outDir", dist],
		],
		{ cwd: pkgDir, encoding: "utf8" }
	)
	if (run.status !== 0) {
		process.stderr.write(`${run.stdout}${run.stderr}`)
		throw new Error(`dts-values: tsgo failed to emit the declarations of ${relative(root, pkgDir)}`)
	}
	const files = declarationFiles(dist)
	// A package published as ESM only (no `.d.cts` in its `exports`) needs no twins.
	const twins = readFileSync(join(pkgDir, "package.json"), "utf8").includes(".d.cts")
	if (twins) for (const file of files) writeFileSync(file.replace(/\.d\.ts$/, ".d.cts"), commonJsTwin(readFileSync(file, "utf8")))
	console.log(`dts-values: ${files.length} declaration files${twins ? " and their .d.cts twins" : ""} in ${Date.now() - started} ms`)
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) emitDeclarations(process.cwd())
