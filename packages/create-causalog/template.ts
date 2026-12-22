/**
 * The template `create-causalog` copies: the getting-started guide's end state, generated from
 * `examples/getting-started` (the guide's tested code) so it cannot drift from the guide (DOC03).
 *
 *   node template.ts [outDir]      # default: dist/template (the build runs it)
 *
 * What it takes from the example: every source file (`src/first.ts` is the install check of step 1), the tests of
 * the steps that run on the memory store (`install.test.ts` and `deploying.test.ts` read the docs site and the
 * deploy workflow, which a new project does not have), `tsconfig.json` and `vitest.config.ts` (without the
 * repository's source resolution). It rewrites the
 * guide's `docs-site/guide/<page>.md` references to the published pages, drops the `#region` markers the pages
 * include by, and writes a `package.json` whose `workspace:` ranges are the packages' versions.
 *
 * `AGENTS.md` is a copy of `packages/causalog/AGENTS.md`, the guide for coding agents that the `causalog` package
 * ships: one file is the source of both, so the project's copy is the one of the release `create-causalog` was
 * built with. The project installs `causalog` by a caret range, so a later `causalog` release may ship a newer
 * `AGENTS.md` than the project's copy until `create-causalog` is released again. `files/`
 * adds the README, a `CLAUDE.md` that points to `AGENTS.md`, and the `.gitignore` (stored as `gitignore`: npm drops
 * `.gitignore` from a tarball).
 */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { namePlaceholder } from "./src/create.ts"

const here = import.meta.dirname
const root = resolve(here, "..", "..")
const example = join(root, "examples", "getting-started")

/** The guide's pages, as published (`docs-site/.vitepress/config.mts`'s base). */
export const guideUrl = "https://hzmmohamed.github.io/causalog/guide/"

/** The guide for coding agents, as the `causalog` package ships it: the project's `AGENTS.md` is this file. */
export const agentsGuide = join(root, "packages", "causalog", "AGENTS.md")

/** Tests of the example the template leaves out. */
const skipped = new Set(["test/install.test.ts", "test/deploying.test.ts"])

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

/**
 * The example's vitest config without the repository's source resolution (`vitest.shared.ts`): a project installs the
 * packages built, and has no such file.
 */
export const standaloneConfig = (config: string): string => {
	const out = config.replace(/\nimport \{ fromSource \} from "[^"]*vitest\.shared\.ts"\n/, "").replace(/\t\.\.\.fromSource,\n/, "")
	if (out.includes("vitest.shared") || out.includes("fromSource"))
		throw new Error("template: examples/getting-started/vitest.config.ts uses vitest.shared.ts in a way template.ts does not remove")
	return out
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
	cpSync(join(example, "tsconfig.json"), join(out, "tsconfig.json"))
	writeFileSync(join(out, "vitest.config.ts"), standaloneConfig(readFileSync(join(example, "vitest.config.ts"), "utf8")))
	writeFileSync(join(out, "package.json"), `${JSON.stringify(manifest(), null, "\t")}\n`)
	cpSync(agentsGuide, join(out, "AGENTS.md"))
	cpSync(join(here, "files"), out, { recursive: true })
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const out = resolve(process.argv[2] ?? join(here, "dist", "template"))
	writeTemplate(out)
	console.log(`template written to ${out}`)
}
