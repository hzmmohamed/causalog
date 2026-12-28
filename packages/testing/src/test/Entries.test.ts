/**
 * #370 (TE-9, TE-11, TE-12): what each entry of @causalog/testing claims. The root is what an application's tests
 * import, with no vitest behind it; a store author's suites and the library fixtures are `./store`; the laws are
 * `./internal`, and `Verify` re-exports neither `Lock` nor `Report`.
 */
import { existsSync, readFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"

import { describe, expect, it } from "vitest"

import * as Verify from "../Verify.js"

const src = join(import.meta.dirname, "..")
const pkg = join(src, "..")

interface Manifest {
	readonly exports: Record<string, unknown>
	readonly peerDependenciesMeta?: Record<string, { readonly optional?: boolean }>
}

const manifest = (): Manifest => JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")) as Manifest

/** The entries an API report has a section for: its `## \`<entry>\`` headings. */
const reportSections = (report: string): Array<string> => [...report.matchAll(/^## `([^`]+)`$/gm)].map((m) => m[1]!)

const VITEST = /^(vitest|@effect\/vitest)(\/|$)/

/** Every specifier a module imports or re-exports: static, type-only, side-effect and literal dynamic imports. */
const specifiers = (text: string): Array<string> => {
	const code = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "")
	return [
		...[...code.matchAll(/\b(?:import|export)\s[^'"`;]*?\bfrom\s*["']([^"']+)["']/g)].map((m) => m[1]!),
		...[...code.matchAll(/\bimport\s*["']([^"']+)["']/g)].map((m) => m[1]!),
		...[...code.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)].map((m) => m[1]!),
	]
}

/** The file a relative specifier names, from the module at `from`: `./x.js` is `./x.ts`. */
const resolveRelative = (from: string, specifier: string, exists: (path: string) => boolean): string => {
	const base = resolve(dirname(from), specifier)
	const candidates = [base.replace(/\.js$/, ".ts"), `${base}.ts`, join(base, "index.ts"), base]
	return candidates.find(exists) ?? candidates[0]!
}

/**
 * Walks the relative imports from `entry` and reports each module that imports vitest or @effect/vitest, as the
 * import chain from the entry: `index.ts → conformance/index.ts → x.ts imports @effect/vitest`.
 */
const vitestReached = (
	entry: string,
	read: (path: string) => string = (path) => readFileSync(path, "utf8"),
	exists: (path: string) => boolean = existsSync,
	root: string = src
): Array<string> => {
	const parent = new Map<string, string | undefined>([[entry, undefined]])
	const queue = [entry]
	const found: Array<string> = []
	const chain = (path: string): string => {
		const links: Array<string> = []
		for (let at: string | undefined = path; at !== undefined; at = parent.get(at)) links.unshift(relative(root, at))
		return links.join(" → ")
	}
	while (queue.length > 0) {
		const path = queue.shift()!
		for (const specifier of specifiers(read(path))) {
			if (VITEST.test(specifier)) found.push(`${chain(path)} imports ${specifier}`)
			else if (specifier.startsWith(".")) {
				const next = resolveRelative(path, specifier, exists)
				if (!parent.has(next)) {
					parent.set(next, path)
					queue.push(next)
				}
			}
		}
	}
	return found
}

describe("#370: the entries of @causalog/testing", () => {
	it("#370: the testing root reaches no vitest, and ./store does", () => {
		// The walk reports a planted chain, through a re-export, a type import and a multi-line import, and ignores a
		// comment that names vitest, so an empty result below is not a walk that finds nothing.
		const planted: Record<string, string> = {
			"/p/index.ts": '// import { it } from "vitest"\nexport * from "./a.js"\nexport { b } from "./b/index.js"\n',
			"/p/a.ts": 'import type { Story } from "./c.js"\nexport const a = 1\n',
			"/p/b/index.ts": 'import {\n\tdescribe,\n\tit,\n} from "@effect/vitest"\nexport const b = 2\n',
			"/p/c.ts": 'import { expect } from "vitest"\nexport type Story = 1\n',
		}
		expect(
			vitestReached(
				"/p/index.ts",
				(path) => planted[path]!,
				(path) => path in planted,
				"/p"
			)
		).toEqual(["index.ts → b/index.ts imports @effect/vitest", "index.ts → a.ts → c.ts imports vitest"])

		expect(vitestReached(join(src, "index.ts"))).toEqual([])
		expect(vitestReached(join(src, "store.ts")).some((line) => line.endsWith(" imports @effect/vitest"))).toBe(true)
	})

	it("#370: a store author's suites come from @causalog/testing/store", async () => {
		const root = Object.keys(await import("../index.js"))
		const meta = manifest().peerDependenciesMeta ?? {}
		expect.soft({
			storeEntry: Object.hasOwn(manifest().exports, "./store"),
			rootRegistrars: ["Conformance", "runDifferential", "differential"].filter((name) => root.includes(name)),
			vitestOptional: meta["vitest"]?.optional === true,
			effectVitestOptional: meta["@effect/vitest"]?.optional === true,
		}).toEqual({ storeEntry: true, rootRegistrars: [], vitestOptional: true, effectVitestOptional: true })

		const store = (await import(/* @vite-ignore */ "../store.js")) as typeof import("../store.js")
		expect(typeof store.Conformance.suite).toBe("function")
		expect(typeof store.runDifferential).toBe("function")
		expect(store.Conformance.everyCapability).toBeDefined()
	})

	it("#370: the testing root exports no fixtures", async () => {
		const root = Object.keys(await import("../index.js"))
		expect.soft({
			fixtures: ["testActor", "BOOK", "MARY", "libraryRegistry", "seedLibrary"].filter((name) => root.includes(name)),
			story: root.includes("Story"),
			verify: root.includes("Verify"),
		}).toEqual({ fixtures: [], story: true, verify: true })

		const store = (await import(/* @vite-ignore */ "../store.js")) as typeof import("../store.js")
		expect(["BOOK", "MARY", "libraryRegistry", "seedLibrary"].filter((name) => !Object.hasOwn(store, name))).toEqual([])
	})

	it("#370: the laws are @causalog/testing/internal, and Verify re-exports neither Lock nor Report", () => {
		// The section reader finds a planted heading and skips the error catalogue, so its results below are not a
		// reader that finds nothing.
		expect(reportSections("# x\n\n## `.`\n\n## `./planted`\n\n## Error catalogue\n")).toEqual([".", "./planted"])

		const sections = reportSections(readFileSync(join(pkg, "..", "..", "api", "causalog-testing.api.md"), "utf8"))
		const verify = Object.keys(Verify)
		expect({
			internalEntry: Object.hasOwn(manifest().exports, "./internal"),
			lawsEntry: Object.hasOwn(manifest().exports, "./laws"),
			internalSection: sections.includes("./internal"),
			lawsSection: sections.includes("./laws"),
			verifyLock: verify.includes("Lock"),
			verifyReport: verify.includes("Report"),
			verifyModel: verify.includes("model"),
		}).toEqual({
			internalEntry: true,
			lawsEntry: false,
			internalSection: true,
			lawsSection: false,
			verifyLock: false,
			verifyReport: false,
			verifyModel: true,
		})
	})
})

// ============================================================================
// #505 (TE-8, V-5): a store author's suite is the Conformance namespace
// ============================================================================

describe("#505: @causalog/testing/store", () => {
	it("#505: @causalog/testing/store exports the Conformance namespace and no bug or todo id types", async () => {
		const store: Record<string, unknown> = await import("../store.js")
		const keys = Object.keys(store)
		for (const key of ["Conformance", "runDifferential", "differential", "compare"]) expect(keys).toContain(key)
		for (const key of ["runConformance", "everyCapability", "noCapability"]) expect(keys).not.toContain(key)
		const conformance = Object.keys(store["Conformance"] as object)
		for (const key of ["suite", "everyCapability", "noCapability"]) expect(conformance).toContain(key)
		expect(readFileSync(join(src, "store.ts"), "utf8")).not.toMatch(/\b(BugId|TodoId|KnownGap)\b/)
	})
})
