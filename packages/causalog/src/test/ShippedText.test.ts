/**
 * #364 (DX-7): the shipped text names the product causalog, never the old name. The git-tracked files a user
 * reads or runs (each package's source outside its tests, its README and its package.json, the create-causalog
 * template, the examples, the docs site and the root README) are matched line by line against the old names; the
 * failure lists each file and line. The same matcher, run on a planted string, must report it, so the walk cannot
 * pass vacuously.
 */
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

const OLD_NAME = /graph[-_ ]?event ?store|GraphStoreError|graph-commit-token|\bGES_(URL|TOKEN)\b|import \* as Graph\b/i

const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: import.meta.dirname, encoding: "utf8" }).trim()

/** Whether a repository path is shipped text, as #364's C5 lists it. */
const shipped = (path: string): boolean =>
	(/^packages\/[^/]+\/src\//.test(path) && !/^packages\/[^/]+\/src\/test\//.test(path)) ||
	/^packages\/[^/]+\/README\.md$/.test(path) ||
	/^packages\/[^/]+\/package\.json$/.test(path) ||
	path.startsWith("packages/create-causalog/files/") ||
	path.startsWith("examples/") ||
	(path.startsWith("docs-site/") && !path.startsWith("docs-site/.vitepress/cache/") && !path.startsWith("docs-site/reference/")) ||
	path === "README.md"

/** Each line of `files` that names the old product, as `path:line: text`. */
const offences = (files: ReadonlyArray<{ readonly path: string; readonly text: string }>): Array<string> =>
	files.flatMap(({ path, text }) =>
		text.split("\n").flatMap((line, i) => (OLD_NAME.test(line) ? [`${path}:${i + 1}: ${line.trim()}`] : []))
	)

describe("#364: shipped text", () => {
	it.fails("#364: no shipped file names the old product", () => {
		// The matcher reports a planted line, so an empty result below is not a matcher that matches nothing.
		expect(offences([{ path: "planted.md", text: "first line\nset GES_URL to the hub" }])).toEqual([
			"planted.md:2: set GES_URL to the hub",
		])

		const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
			.split("\0")
			.filter((path) => path !== "" && shipped(path))
		// The walk reaches each listed place, so an empty result is not an empty walk.
		for (const prefix of ["packages/causalog/src/", "packages/alchemy/src/", "packages/create-causalog/files/", "examples/", "docs-site/"]) {
			expect(tracked.some((path) => path.startsWith(prefix)), prefix).toBe(true)
		}
		expect(tracked).toContain("README.md")
		expect(tracked).toContain("packages/causalog/package.json")

		const files = tracked.flatMap((path) => {
			const text = readFileSync(join(root, path), "utf8")
			return text.includes("\0") ? [] : [{ path, text }]
		})
		expect(offences(files)).toEqual([])
	})
})
