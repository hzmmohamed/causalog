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
 * condition of `exports`: a CommonJS consumer under `node16` cannot import an ESM declaration file (TS1479).
 *
 * The package's `exports` publish the files under `<package>/types/<Module>`, types only, so a user's own
 * declarations can name a type of a module no entry exports (`import("causalog/types/Command").Make`).
 */
import { spawnSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"

/** Every relative import of a `.d.ts` file's text named as its CommonJS twin: `"./Model.js"` becomes `"./Model.cjs"`. */
export const commonJsTwin = (text: string): string =>
	text.replace(/((?:from|import)\s*\(?\s*)(["'])(\.\.?\/[^"']*?)\.js\2/g, "$1$2$3.cjs$2")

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
