/**
 * #584 (G8a): an editor's hover over a namespace member, read through the built packages, shows the member's own
 * comment and example, as it does over the source. The consumer is written under the package's `build/`, so
 * `causalog` and `@causalog/sync` resolve to their `dist` through `exports`, and read with TypeScript's language
 * service twice: against `dist`, and with the `@causalog/source` condition against the source, the control. The
 * check reads `dist/`, which CI builds before it tests.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "@effect/vitest"
import ts from "typescript"

const pkg = join(import.meta.dirname, "..", "..")

/** Two language services over the two packages' declarations or sources; a few seconds on a loaded runner. */
const timeout = 60_000

const consumer = `import { Commands, Model, Queries, Registry } from "causalog"
import { Sync } from "@causalog/sync/hub"

export const members = [Queries.run, Model.kit, Registry.define, Sync.layerHub, Commands.run, Sync.layerHubTrusted]
`

const base: ts.CompilerOptions = {
	strict: true,
	skipLibCheck: true,
	noEmit: true,
	module: ts.ModuleKind.NodeNext,
	moduleResolution: ts.ModuleResolutionKind.NodeNext,
	target: ts.ScriptTarget.ES2022,
	lib: ["lib.es2022.d.ts", "lib.dom.d.ts"],
	types: ["node"],
}

/** A hover as an editor shows it: the documentation's text, and each JSDoc tag's name and text. */
type Hover = { readonly documentation: string; readonly tags: ReadonlyArray<{ readonly name: string; readonly text: string }> }

/** The hover over each member's name (`run` in `Queries.run`) in `file`, read with `options`. */
const hoversOf = (dir: string, file: string, options: ts.CompilerOptions, members: ReadonlyArray<string>) => {
	const text = readFileSync(file, "utf8")
	const host: ts.LanguageServiceHost = {
		getCompilationSettings: () => options,
		getScriptFileNames: () => [file],
		getScriptVersion: () => "1",
		getScriptSnapshot: (name) => (existsSync(name) ? ts.ScriptSnapshot.fromString(readFileSync(name, "utf8")) : undefined),
		getCurrentDirectory: () => dir,
		getDefaultLibFileName: (o) => ts.getDefaultLibFilePath(o),
		fileExists: ts.sys.fileExists,
		readFile: ts.sys.readFile,
		readDirectory: ts.sys.readDirectory,
		directoryExists: ts.sys.directoryExists,
		getDirectories: ts.sys.getDirectories,
		realpath: ts.sys.realpath,
	}
	const service = ts.createLanguageService(host, ts.createDocumentRegistry())
	const hovers = new Map<string, Hover>()
	for (const member of members) {
		const at = text.indexOf(member) + member.indexOf(".") + 1
		const info = service.getQuickInfoAtPosition(file, at)
		hovers.set(member, {
			documentation: ts.displayPartsToString(info?.documentation).trim(),
			tags: (info?.tags ?? []).map((tag) => ({ name: tag.name, text: ts.displayPartsToString(tag.text).trim() })),
		})
	}
	service.dispose()
	return hovers
}

describe("Declarations that keep their names (#584)", () => {
	it.fails(
		"#584: an editor's hover through the built packages shows a namespace member's comment and example",
		() => {
			// Under the package, so `causalog` and `@causalog/sync` resolve to their dist through `exports`.
			const dir = join(pkg, "build", "consumer-hover")
			rmSync(dir, { recursive: true, force: true })
			mkdirSync(dir, { recursive: true })
			const file = join(dir, "consumer.ts")
			writeFileSync(file, consumer)

			for (const members of [
				["Queries.run", "Model.kit", "Registry.define", "Sync.layerHub"],
				["Commands.run", "Sync.layerHubTrusted"],
			]) {
				const source = hoversOf(dir, file, { ...base, customConditions: ["@causalog/source"] }, members)
				const built = hoversOf(dir, file, base, members)
				for (const member of members) {
					// The control: the source hover reads the member's comment, so an empty one is not a probe that reads nothing.
					expect({ member, documentation: source.get(member)!.documentation }).not.toEqual({ member, documentation: "" })
					expect({ member, ...built.get(member)! }).toEqual({ member, ...source.get(member)! })
				}
				if (members.includes("Registry.define")) {
					expect(built.get("Registry.define")!.documentation).toContain("```ts")
				}
			}
		},
		timeout
	)
})
