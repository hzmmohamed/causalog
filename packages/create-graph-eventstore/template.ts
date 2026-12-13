/**
 * The template `create-graph-eventstore` copies: the getting-started guide's end state, generated from
 * `examples/getting-started` (the guide's tested code) so it cannot drift from the guide (DOC03).
 *
 *   node template.ts [outDir]      # default: dist/template (the build runs it)
 *
 * What it takes from the example: every source file but `src/first.ts` (the install check of step 1), the tests of
 * the steps that run on the memory store (`install.test.ts` and `deploying.test.ts` read the docs site and the
 * deploy workflow, which a new project does not have), `tsconfig.json` and `vitest.config.ts`. It rewrites the
 * guide's `docs-site/guide/<page>.md` references to the published pages, drops the `#region` markers the pages
 * include by, and writes a `package.json` whose `workspace:` ranges are the packages' versions. `files/` adds the
 * README and the `.gitignore` (stored as `gitignore`: npm drops `.gitignore` from a tarball).
 */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { namePlaceholder } from "./src/create.ts"

const here = import.meta.dirname
const root = resolve(here, "..", "..")
const example = join(root, "examples", "getting-started")

/** The guide's pages, as published (`docs-site/.vitepress/config.mts`'s base). */
export const guideUrl = "https://hzmmohamed.github.io/graph-eventstore/guide/"

/** Sources and tests of the example the template leaves out. */
const skipped = new Set(["src/first.ts", "test/install.test.ts", "test/deploying.test.ts"])

const rewrite = (source: string): string =>
	source
		.split("\n")
		.filter((line) => !/^\s*\/\/ #(end)?region\b/.test(line))
		.join("\n")
		.replace(/docs-site\/guide\/([\w-]+)\.md/g, (_, page: string) => `${guideUrl}${page}`)

type Manifest = {
	name: string
	version: string
	scripts?: Record<string, string>
	dependencies?: Record<string, string>
	devDependencies?: Record<string, string>
}

const read = (file: string) => JSON.parse(readFileSync(file, "utf8")) as Manifest

/** Each workspace package's version, by name. */
const versions = (): Map<string, string> =>
	new Map(
		readdirSync(join(root, "packages"))
			.map((dir) => join(root, "packages", dir, "package.json"))
			.filter(existsSync)
			.map((file) => read(file))
			.map((pkg) => [pkg.name, pkg.version] as const)
	)

const pinned = (deps: Record<string, string> | undefined, known: Map<string, string>): Record<string, string> =>
	Object.fromEntries(
		Object.entries(deps ?? {}).map(([name, range]) => {
			if (!range.startsWith("workspace:")) return [name, range]
			const version = known.get(name)
			if (version === undefined) throw new Error(`template: ${name} is not a workspace package`)
			return [name, `^${version}`]
		})
	)

export const manifest = (): Record<string, unknown> => {
	const source = read(join(example, "package.json"))
	const known = versions()
	return {
		name: namePlaceholder,
		private: true,
		version: "0.0.0",
		type: "module",
		scripts: {
			test: "vitest run",
			typecheck: "tsc --noEmit",
			serve: source.scripts?.["serve"],
			migrate: source.scripts?.["migrate"],
		},
		engines: { node: ">=22.18" },
		dependencies: pinned(source.dependencies, known),
		devDependencies: pinned(source.devDependencies, known),
	}
}

/** Writes the template to `out`, replacing what is there. */
export const writeTemplate = (out: string): void => {
	rmSync(out, { recursive: true, force: true })
	mkdirSync(out, { recursive: true })
	for (const dir of ["src", "test"]) {
		mkdirSync(join(out, dir))
		for (const file of readdirSync(join(example, dir)).sort()) {
			if (skipped.has(`${dir}/${file}`) || !file.endsWith(".ts")) continue
			writeFileSync(join(out, dir, file), rewrite(readFileSync(join(example, dir, file), "utf8")))
		}
	}
	for (const file of ["tsconfig.json", "vitest.config.ts"]) cpSync(join(example, file), join(out, file))
	writeFileSync(join(out, "package.json"), `${JSON.stringify(manifest(), null, "\t")}\n`)
	cpSync(join(here, "files"), out, { recursive: true })
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const out = resolve(process.argv[2] ?? join(here, "dist", "template"))
	writeTemplate(out)
	console.log(`template written to ${out}`)
}
