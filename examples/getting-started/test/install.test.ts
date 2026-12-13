// docs-site/guide/install.md: the packages the page installs bring every peer dependency they need, and the first
// program the page runs (an empty registry on the memory store) runs.
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"

const root = join(import.meta.dirname, "..", "..", "..")
const page = readFileSync(join(root, "docs-site", "guide", "install.md"), "utf8")

/** The packages each `npm install` line of the page names (`-D` ones included), by name. */
const installed = (text: string) =>
	[...text.matchAll(/^npm install (.+)$/gm)].flatMap((m) =>
		m[1]!.split(/\s+/).filter((word) => !word.startsWith("-") && word !== "#" && /^[@a-z]/.test(word))
	)

const manifestOf = (dir: string) =>
	JSON.parse(readFileSync(join(root, "packages", dir, "package.json"), "utf8")) as {
		readonly name: string
		readonly peerDependencies?: Record<string, string>
	}

describe("install", () => {
	it("installs every peer dependency of the packages it installs", () => {
		const names = installed(page)
		expect(names).toContain("graph-eventstore")
		expect(names).toContain("effect")
		const ours = ["graph-eventstore", "graph-eventstore-api", "graph-eventstore-testing", "graph-eventstore-postgres"]
		for (const dir of ours) {
			const manifest = manifestOf(dir)
			if (!names.includes(manifest.name)) continue
			for (const peer of Object.keys(manifest.peerDependencies ?? {})) expect(names, `${manifest.name} needs ${peer}`).toContain(peer)
		}
	})

	it("runs the first program", async () => {
		// #region first
		const { Registry } = await import("graph-eventstore")
		const { Memory } = await import("graph-eventstore/memory")

		const registry = Registry.define({})
		await Effect.runPromise(Effect.provide(Effect.log("the store is up"), Memory.layer(registry)))
		// #endregion first
	})
})
