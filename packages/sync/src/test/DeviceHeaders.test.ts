/**
 * The device modules' headers (#535, SY-9): each opens with what the module
 * is for, in one paragraph, then an example an application could compile, and
 * says what the code does rather than what it used to do.
 *
 * - every header of `src/device/*.ts` has one paragraph, then a ` ```ts ` block,
 *   and no `## ` section;
 * - every such block type-checks as an application's module: it imports
 *   `@causalog/sync`, its subpaths, `causalog` and `effect` as an application
 *   does, and nothing by a relative path;
 * - no device module's comments tell its history, or a domain the examples do
 *   not use.
 */
import { readdirSync, readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "@effect/vitest"
import ts from "typescript"

const here = dirname(fileURLToPath(import.meta.url))
const packageRoot = resolve(here, "../..")
const deviceDir = join(packageRoot, "src/device")

/** The device modules, by file name, sorted. */
const deviceModules = (): ReadonlyArray<string> =>
	readdirSync(deviceDir)
		.filter((name) => name.endsWith(".ts"))
		.sort()

/** The file's leading `/** … *\/` comment, each line's leading ` * ` removed, the text trimmed. */
const headerOf = (text: string): string => {
	const match = /^\s*\/\*\*([\s\S]*?)\*\//.exec(text)
	if (match === null) return ""
	return match[1]!
		.split("\n")
		.map((line) => line.replace(/^\s*\* ?/, ""))
		.join("\n")
		.trim()
}

/** The ` ```ts ` blocks of a header, each its body. */
const blocksOf = (header: string): ReadonlyArray<string> => {
	const blocks: Array<string> = []
	const lines = header.split("\n")
	for (let i = 0; i < lines.length; i++) {
		if (lines[i] !== "```ts") continue
		const end = lines.findIndex((line, j) => j > i && line === "```")
		if (end === -1) break
		blocks.push(lines.slice(i + 1, end).join("\n"))
		i = end
	}
	return blocks
}

/** What is wrong with a header's shape, or `undefined` when it opens with one paragraph and an example. */
const shapeProblem = (header: string): string | undefined => {
	const lines = header.split("\n")
	const headings = lines.filter((line) => line.startsWith("## "))
	if (headings.length > 0) return `holds a "## " heading: ${headings.join(" | ")}`
	const fence = lines.indexOf("```ts")
	if (fence === -1) return "has no ```ts block"
	if (fence < 2 || lines[fence - 1] !== "") return "its ```ts block does not follow a paragraph and one blank line"
	const above = lines.slice(0, fence - 1)
	if (above.some((line) => line.trim() === "")) return "its ```ts block follows more than one paragraph"
	return undefined
}

/** Where each example is served: `src/test/header-examples/<Module>.<n>.ts`. */
const examplePath = (module: string, n: number) =>
	join(packageRoot, "src/test/header-examples", `${module.replace(/\.ts$/, "")}.${n}.ts`)

/**
 * Type-checks `files` (path to text) as an application's modules: a program over these files alone, with the
 * package's tsconfig and the source condition, every other file read from disk. Each file's diagnostics, as text.
 */
const typeCheck = (files: ReadonlyMap<string, string>): ReadonlyMap<string, ReadonlyArray<string>> => {
	const parsed = ts.getParsedCommandLineOfConfigFile(join(packageRoot, "tsconfig.json"), {}, {
		...ts.sys,
		onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
			throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"))
		},
	})
	if (parsed === undefined) throw new Error("packages/sync/tsconfig.json did not parse")
	const options: ts.CompilerOptions = { ...parsed.options, customConditions: ["@causalog/source"], noEmit: true }
	const host = ts.createCompilerHost(options)
	const fileExists = host.fileExists.bind(host)
	const readFile = host.readFile.bind(host)
	const getSourceFile = host.getSourceFile.bind(host)
	host.fileExists = (path) => files.has(resolve(path)) || fileExists(path)
	host.readFile = (path) => files.get(resolve(path)) ?? readFile(path)
	host.getSourceFile = (path, languageVersion, onError, shouldCreate) => {
		const text = files.get(resolve(path))
		return text === undefined
			? getSourceFile(path, languageVersion, onError, shouldCreate)
			: ts.createSourceFile(path, text, languageVersion, true)
	}
	const program = ts.createProgram({ rootNames: [...files.keys()], options, host })
	return new Map(
		[...files.keys()].map((path) => [
			path,
			ts
				.getPreEmitDiagnostics(program, program.getSourceFile(path))
				.map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")),
		])
	)
}

/** The lines of `text` that tell history, or a domain the examples do not use. */
const historyLines = (text: string): ReadonlyArray<string> =>
	text
		.split("\n")
		.filter((line) => /\bused to\b|\bsurveys?\b|phone in the field|training mode|call sites it replaces/i.test(line))

describe("#535: the device modules' headers", () => {
	it.fails("#535: every device module's header opens with one paragraph and an example", () => {
		const modules = deviceModules()
		expect(modules.length).toBeGreaterThanOrEqual(7)
		const problems = Object.fromEntries(
			modules.flatMap((module) => {
				const problem = shapeProblem(headerOf(readFileSync(join(deviceDir, module), "utf8")))
				return problem === undefined ? [] : [[module, problem]]
			})
		)
		expect(problems).toEqual({})
	})

	it.fails(
		"#535: every device module's header example type-checks as an application's module",
		() => {
			const modules = deviceModules()
			expect(modules.length).toBeGreaterThanOrEqual(7)

			const examples = new Map<string, string>()
			const blocksPerModule: Record<string, number> = {}
			for (const module of modules) {
				const blocks = blocksOf(headerOf(readFileSync(join(deviceDir, module), "utf8")))
				blocksPerModule[module] = blocks.length
				blocks.forEach((block, i) => examples.set(examplePath(module, i + 1), block))
			}

			// Planted beside them, so the checker cannot pass on nothing: one module that compiles, one that does not.
			const plantedGood = join(packageRoot, "src/test/header-examples/Planted.good.ts")
			const plantedBad = join(packageRoot, "src/test/header-examples/Planted.bad.ts")
			const planted = new Map([
				[plantedGood, 'import { StreamState } from "@causalog/sync/device"\n\nexport const state = StreamState.layerMemory\n'],
				[plantedBad, 'import { StreamState } from "@causalog/sync/device"\n\nexport const state = StreamState.nope\n'],
			])

			const diagnostics = typeCheck(new Map([...examples, ...planted]))
			expect(diagnostics.get(plantedGood)).toEqual([])
			const bad = diagnostics.get(plantedBad) ?? []
			expect(bad).toHaveLength(1)
			expect(bad[0]).toContain("nope")

			// Every module shows at least one example, and no example imports by a relative path.
			expect(Object.entries(blocksPerModule).filter(([, n]) => n === 0).map(([module]) => module)).toEqual([])
			const relative = [...examples].filter(([, text]) => /(?:\bfrom|\bimport)\s*\(?\s*["']\./.test(text))
			expect(relative.map(([path]) => path)).toEqual([])

			const failing = Object.fromEntries(
				[...examples.keys()].flatMap((path) => {
					const found = diagnostics.get(path) ?? []
					return found.length === 0 ? [] : [[path.slice(packageRoot.length + 1), found]]
				})
			)
			expect(failing).toEqual({})
		},
		60_000
	)

	it.fails("#535: the device modules' comments say what the code does, not what it used to do", () => {
		// The scan, on a planted text: both lines are found.
		const planted = [
			"/**",
			" * It used to be filed under the selection's key",
			" * there are no remote logs on a phone in the field",
			" */",
		].join("\n")
		expect(historyLines(planted)).toEqual([
			" * It used to be filed under the selection's key",
			" * there are no remote logs on a phone in the field",
		])

		const modules = deviceModules()
		expect(modules.length).toBeGreaterThanOrEqual(7)
		const found = Object.fromEntries(
			modules.flatMap((module) => {
				const lines = historyLines(readFileSync(join(deviceDir, module), "utf8"))
				return lines.length === 0 ? [] : [[module, lines]]
			})
		)
		expect(found).toEqual({})
	})
})
