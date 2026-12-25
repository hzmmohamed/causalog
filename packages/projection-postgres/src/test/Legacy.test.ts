/**
 * #201 (T45a): the legacy projectors are gone from the repository, and `effect-wide-event` is no dependency of the
 * core (DR-31). Both are read from the tree, since the code is in no published entry and no behaviour shows a
 * deletion.
 *
 * C1 reads the git-tracked `.ts` files of `packages/*\/src` and `examples/*\/{src,test}`: the three old modules are
 * gone, no file imports a module of their names, and none names the old free builder. C2 reads the core's
 * `package.json`, every `.ts` file of `packages/*\/src`, and the core's importers entry of `pnpm-lock.yaml`. Each
 * failure lists the file and line. Controls show each scan reads what it claims to: the runtime's modules exist, the
 * import scan finds `projector/Warm.ts`'s import of `Runtime.js`, the package names `effect`, and the lockfile entry
 * names `effect-qb`.
 */
import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

const CORE = "packages/causalog/"
const SRC = `${CORE}src/`

/** The old modules, which must not exist. */
const GONE = [`${SRC}RelationalProjector.ts`, `${SRC}InMemoryProjector.ts`, `${SRC}projector/QueueProducer.ts`]
/** The runtime's modules, which must (the control of the paths above). */
const PRESENT = ["packages/projection-postgres/src/Runtime.ts", "packages/projection-postgres/src/CatchUp.ts"]
/** A module that imports `Runtime.js` (the control of the import scan). */
const WARM = "packages/projection-postgres/src/Warm.ts"

/** The file names an import of an old module ends in. */
const OLD_SPECIFIERS = ["RelationalProjector.js", "InMemoryProjector.js", "QueueProducer.js"]
/** The old free builder's name, assembled so that this file does not name it. */
const FREE_BUILDER = new RegExp(`\\b${["Free", "Relational", "Projector"].join("")}\\b`)

const WIDE_EVENT = "effect-wide-event"
const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] as const

const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: import.meta.dirname, encoding: "utf8" }).trim()

interface Source {
	readonly path: string
	readonly text: string
}

interface Import {
	/** `path:line`. */
	readonly at: string
	readonly specifier: string
}

/**
 * Every import specifier of a source: static imports and re-exports (`… from "x"`), side-effect imports
 * (`import "x"`), dynamic imports and import types (`import("x")`).
 */
const IMPORT = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["']([^"'\n]+)["']/g

const importsOf = (source: Source): Array<Import> =>
	Array.from(source.text.matchAll(IMPORT), (m) => ({
		at: `${source.path}:${source.text.slice(0, m.index).split("\n").length}`,
		specifier: m[1]!,
	}))

const linesMatching = (source: Source, pattern: RegExp): Array<string> =>
	source.text
		.split("\n")
		.flatMap((line, i) => (pattern.test(line) ? [`${source.path}:${i + 1}: ${line.trim()}`] : []))

const read = (path: string): Source => ({ path, text: readFileSync(join(root, path), "utf8") })

/** The git-tracked `.ts` files whose repository path matches `pattern`. */
const tracked = (pattern: RegExp): Array<Source> =>
	execFileSync("git", ["ls-files", "-z", "packages", "examples"], { cwd: root, encoding: "utf8" })
		.split("\0")
		.filter((path) => path.endsWith(".ts") && pattern.test(path))
		.map(read)

/** `packages/*\/src/**\/*.ts`. */
const PACKAGE_SOURCES = /^packages\/[^/]+\/src\//
/** `examples/*\/{src,test}/**\/*.ts`. */
const EXAMPLE_SOURCES = /^examples\/[^/]+\/(?:src|test)\//

/** The `packages/causalog` entry of the lockfile's `importers:`: from its key to the next key of its indentation. */
const coreImporter = (lockfile: string): string => {
	const lines = lockfile.split("\n")
	const starts = lines.flatMap((line, i) => (line === "  packages/causalog:" ? [i] : []))
	expect(starts, "pnpm-lock.yaml has one importers entry for packages/causalog").toHaveLength(1)
	const start = starts[0]!
	const next = lines.findIndex((line, i) => i > start && /^ {2}\S/.test(line))
	return lines.slice(start, next === -1 ? undefined : next).join("\n")
}

/** The keys of the lockfile entry's dependency maps (`      name:` at six spaces). */
const importerNames = (entry: string): Array<string> =>
	Array.from(entry.matchAll(/^ {6}'?([^':\s]+)'?:/gm), (m) => m[1]!)

describe("#201: the legacy projectors", () => {
	it("#201: the core holds no legacy projector", () => {
		const sources = [...tracked(PACKAGE_SOURCES), ...tracked(EXAMPLE_SOURCES)]
		const paths = new Set(sources.map((s) => s.path))

		// Controls: the runtime's modules are there and read, and the import scan finds Warm.ts's import of the runtime.
		for (const path of PRESENT) {
			expect(existsSync(join(root, path)), `${path} exists`).toBe(true)
			expect(paths.has(path), `${path} is read`).toBe(true)
		}
		const warm = sources.find((s) => s.path === WARM)
		expect(warm, `${WARM} is read`).toBeDefined()
		expect(importsOf(warm!).map((i) => i.specifier)).toContain("./Runtime.js")
		expect(sources.some((s) => s.path.startsWith("examples/")), "the examples are read").toBe(true)

		expect(GONE.filter((path) => existsSync(join(root, path)))).toEqual([])
		expect(
			sources
				.flatMap(importsOf)
				.filter((i) => OLD_SPECIFIERS.some((name) => i.specifier.endsWith(name)))
				.map((i) => `${i.at}: ${i.specifier}`)
		).toEqual([])
		expect(sources.flatMap((s) => linesMatching(s, FREE_BUILDER))).toEqual([])
	})

	it("#201: effect-wide-event is no dependency of the core (DR-31)", () => {
		const manifest = JSON.parse(read(`${CORE}package.json`).text) as Record<string, Record<string, string> | undefined>
		const named = (name: string) => DEPENDENCY_FIELDS.filter((field) => manifest[field]?.[name] !== undefined)
		const entry = coreImporter(read("pnpm-lock.yaml").text)
		const sources = tracked(PACKAGE_SOURCES)

		// Controls: the manifest's fields are read (it names effect), the entry is the core's (it names effect-qb), and
		// the import scan reads the sources (the core imports effect).
		expect(named("effect").length, `${CORE}package.json names effect`).toBeGreaterThan(0)
		expect(importerNames(entry)).toContain("effect-qb")
		expect(sources.flatMap(importsOf).some((i) => i.specifier === "effect")).toBe(true)

		expect(named(WIDE_EVENT).map((field) => `${CORE}package.json: ${field}`)).toEqual([])
		expect(
			sources
				.flatMap(importsOf)
				.filter((i) => i.specifier === WIDE_EVENT || i.specifier.startsWith(`${WIDE_EVENT}/`))
				.map((i) => `${i.at}: ${i.specifier}`)
		).toEqual([])
		expect(importerNames(entry).filter((name) => name === WIDE_EVENT)).toEqual([])
	})
})
