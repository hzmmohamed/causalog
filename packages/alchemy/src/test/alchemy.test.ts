// The canary's smoke (L04): loads Alchemy through the one importing file and checks every pinned symbol is a
// value, and that the three entries load. Fails when Alchemy renames, moves or removes a pinned symbol (the
// type-check fails first; this catches a symbol that is still typed but gone at runtime).
import { readFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"
import * as Alchemy from "../internal/alchemy.js"

describe("internal/alchemy.ts", () => {
	it.each(Alchemy.PINNED)("%s is a value", (name) => {
		expect(Alchemy[name], `alchemy no longer provides ${name}`).toBeDefined()
	})

	it("re-exports the pinned list and nothing else", () => {
		expect(Object.keys(Alchemy).filter((k) => k !== "PINNED").sort()).toEqual([...Alchemy.PINNED].sort())
	})

	it("ProviderLayer.dual, Binding.Service and the namespaces' functions exist", () => {
		expect(typeof Alchemy.ProviderLayer.dual).toBe("function")
		expect(typeof Alchemy.Binding.Service).toBe("function")
		expect(typeof Alchemy.Provider.succeed).toBe("function")
		expect(typeof Alchemy.Plan.make).toBe("function")
		expect(typeof Alchemy.Apply.apply).toBe("function")
		expect(typeof Alchemy.InMemoryState.inMemoryState).toBe("function")
	})
})

describe("entries", () => {
	it.each(["../index.js", "../Cloudflare.js", "../Testing.js"])("%s loads", async (entry) => {
		await expect(import(entry)).resolves.toBeDefined()
	})
})

/** The entries an API report has a section for: its `## \`<entry>\`` headings. */
const reportSections = (report: string): Array<string> => [...report.matchAll(/^## `([^`]+)`$/gm)].map((m) => m[1]!)

describe("#370: what the package claims", () => {
	it.fails("#370: @causalog/alchemy has no Testing entry", () => {
		// The section reader finds a planted heading and skips the error catalogue, so its results below are not a
		// reader that finds nothing.
		expect(reportSections("# x\n\n## `.`\n\n## `./Planted`\n\n## Error catalogue\n")).toEqual([".", "./Planted"])

		const pkg = join(import.meta.dirname, "..", "..")
		const manifest = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")) as { exports: Record<string, unknown> }
		const sections = reportSections(readFileSync(join(pkg, "..", "..", "api", "causalog-alchemy.api.md"), "utf8"))
		expect({
			root: Object.hasOwn(manifest.exports, "."),
			cloudflare: Object.hasOwn(manifest.exports, "./Cloudflare"),
			testing: Object.hasOwn(manifest.exports, "./Testing"),
			reportCloudflare: sections.includes("./Cloudflare"),
			reportTesting: sections.includes("./Testing"),
		}).toEqual({ root: true, cloudflare: true, testing: false, reportCloudflare: true, reportTesting: false })
	})
})
