// docs-site/guide/install.md: the page installs every package but Alchemy's, with every required peer dependency, and
// the first program of the page (`src/first.ts`: an empty registry on the memory store) runs.
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"

import { program } from "../src/first.ts"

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
		readonly peerDependenciesMeta?: Record<string, { readonly optional?: boolean }>
	}

describe("install", () => {
	it("installs every peer dependency of the packages it installs", () => {
		const names = installed(page)
		expect(names).toContain("causalog")
		expect(names).toContain("effect")
		// Every published package but Alchemy's (its page, deploying.md, installs it) and the template.
		const ours = ["causalog", "api", "testing", "postgres", "sqlite", "kv", "sync", "atom", "auth-oidc"]
		for (const dir of ours) {
			const manifest = manifestOf(dir)
			expect(names, `the page installs ${manifest.name}`).toContain(manifest.name)
			// An optional peer (effect-qb for the core, QL06) is installed only by whoever uses it.
			const required = Object.keys(manifest.peerDependencies ?? {}).filter(
				(peer) => manifest.peerDependenciesMeta?.[peer]?.optional !== true
			)
			for (const peer of required) expect(names, `${manifest.name} needs ${peer}`).toContain(peer)
		}
	})

	it("runs the first program", async () => {
		expect(await Effect.runPromise(program)).toBe(0)
	})
})
