/**
 * #364 (DX-7): the shipped text names the product causalog, never the old name. The git-tracked files a user
 * reads or runs (each package's source outside its tests, its README and its package.json, the create-causalog
 * template, the examples, the docs site and the root README) are matched line by line against the old names; the
 * failure lists each file and line. The same matcher, run on a planted string, must report it, so the walk cannot
 * pass vacuously.
 */
import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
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
	it("#364: no shipped file names the old product", () => {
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

/** A hand-written id brand: an id's type written with a literal tag, `EventId<"…">`, or a cast to one (DX-13, RG-11). */
const HAND_BRAND = /\bEventId<\s*["'`]|\bas EventId\b/

/** Each line of `files` that writes an id brand by hand, as `path:line: text`. */
const handBrands = (files: ReadonlyArray<{ readonly path: string; readonly text: string }>): Array<string> =>
	files.flatMap(({ path, text }) =>
		text.split("\n").flatMap((line, i) => (HAND_BRAND.test(line) ? [`${path}:${i + 1}: ${line.trim()}`] : []))
	)

describe("#365: agent-facing files and docs", () => {
	it("#365: the agent guide ships with causalog and the stale one is gone", () => {
		const manifest = JSON.parse(readFileSync(join(root, "packages/causalog/package.json"), "utf8")) as {
			readonly files: ReadonlyArray<string>
		}
		const guidePath = join(root, "packages/causalog/AGENTS.md")
		const guide = existsSync(guidePath) ? readFileSync(guidePath, "utf8") : ""
		expect({
			shipsAgentsMd: manifest.files.includes("AGENTS.md"),
			guideExists: existsSync(guidePath),
			namesRegistryDefine: guide.includes("Registry.define"),
			namesCommandsRun: guide.includes("Commands.run"),
			namesVerifyModel: guide.includes("Verify.model"),
			staleGuideExists: existsSync(join(root, "packages/causalog/src/AGENTS.md")),
			rootGuideExists: existsSync(join(root, "AGENTS.md")),
		}).toEqual({
			shipsAgentsMd: true,
			guideExists: true,
			namesRegistryDefine: true,
			namesCommandsRun: true,
			namesVerifyModel: true,
			staleGuideExists: false,
			rootGuideExists: true,
		})
	})

	it("#365: no guide page or example writes an id brand by hand", () => {
		// The matcher reports a planted cast, so an empty result below is not a matcher that matches nothing.
		expect(handBrands([{ path: "planted.ts", text: "first line\nconst id = raw as EventId<\"BookAdded\">" }])).toEqual([
			'planted.ts:2: const id = raw as EventId<"BookAdded">',
		])

		const tracked = execFileSync("git", ["ls-files", "-z", "--", "docs-site", "examples"], {
			cwd: root,
			encoding: "utf8",
			maxBuffer: 64 * 1024 * 1024,
		})
			.split("\0")
			.filter((path) => path !== "")
		// The walk reaches both places, so an empty result is not an empty walk.
		for (const prefix of ["docs-site/guide/", "examples/"]) {
			expect(tracked.some((path) => path.startsWith(prefix)), prefix).toBe(true)
		}

		const files = tracked.flatMap((path) => {
			const text = readFileSync(join(root, path), "utf8")
			return text.includes("\0") ? [] : [{ path, text }]
		})
		expect(handBrands(files)).toEqual([])
	})
})

/** The `Graph` import alias (and its `GraphTest`, `GraphAws`, `GraphCloudflare` kin): a use of it, or its import. */
const GRAPH_ALIAS = /\bGraph(?:Test|Aws|Cloudflare)?\.[A-Za-z]|import \* as Graph(?:Test|Aws|Cloudflare)?\b/

/** Each line of `files` that uses the `Graph` alias, as `path:line: text`. */
const graphAliasUses = (files: ReadonlyArray<{ readonly path: string; readonly text: string }>): Array<string> =>
	files.flatMap(({ path, text }) =>
		text.split("\n").flatMap((line, i) => (GRAPH_ALIAS.test(line) ? [`${path}:${i + 1}: ${line.trim()}`] : []))
	)

describe("#414: the Graph alias", () => {
	it("#414: no shipped file or workflow uses the Graph alias", () => {
		// The matcher reports the planted lines and spares prose and other names, so an empty result below is
		// neither a matcher that matches nothing nor one so wide that prose fails it.
		expect(
			graphAliasUses([
				{
					path: "planted.ts",
					text: "yield* Graph.gate(Company)\nimport * as GraphTest from x\nGraphQL.parse(q)\na Dependency Graph. Then",
				},
			])
		).toEqual(["planted.ts:1: yield* Graph.gate(Company)", "planted.ts:2: import * as GraphTest from x"])

		const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
			.split("\0")
			.filter((path) => path !== "" && (shipped(path) || /^\.github\/workflows\/[^/]+\.yml$/.test(path)))
		// The walk reaches the shipped places and the workflows, so an empty result is not an empty walk.
		for (const prefix of ["packages/causalog/src/", "packages/testing/src/", "packages/create-causalog/files/", "examples/", "docs-site/", ".github/workflows/"]) {
			expect(tracked.some((path) => path.startsWith(prefix)), prefix).toBe(true)
		}
		expect(tracked).toContain(".github/workflows/alchemy-canary.yml")

		const files = tracked.flatMap((path) => {
			const text = readFileSync(join(root, path), "utf8")
			return text.includes("\0") ? [] : [{ path, text }]
		})
		expect(graphAliasUses(files)).toEqual([])
	})
})

/**
 * A backlink read under the old word (RG-1): a `"parents.` or `'parents.` selector, or a `.parents.` read (`.parents.find`
 * among them). A line that says it reads the encoded node, which keeps `parents` (#487), is spared.
 */
const PARENTS_READ = /["']parents\.|\.parents\./
const ENCODED = /\bencoded\b/i

/** Each line of `files` that reads a backlink as `parents`, as `path:line: text`. */
const parentsReads = (files: ReadonlyArray<{ readonly path: string; readonly text: string }>): Array<string> =>
	files.flatMap(({ path, text }) =>
		text.split("\n").flatMap((line, i) => (PARENTS_READ.test(line) && !ENCODED.test(line) ? [`${path}:${i + 1}: ${line.trim()}`] : []))
	)

describe("#367: backlinks on the read side", () => {
	it("#367: no guide page or example reads a backlink as parents", () => {
		// The matcher reports the planted reads and spares prose and the encoded node, so an empty result below is
		// neither a matcher that matches nothing nor one so wide that prose or a store author's line fails it.
		expect(
			parentsReads([
				{
					path: "planted.ts",
					text: [
						'lastBorrower: f.latest("BookLoaned", "parents.member"),',
						"const book = loan.parents.book",
						"A read event names its parents. A root has none.",
						"const first = node.parents.find((id) => id !== root) // the encoded node's parents",
					].join("\n"),
				},
			])
		).toEqual(['planted.ts:1: lastBorrower: f.latest("BookLoaned", "parents.member"),', "planted.ts:2: const book = loan.parents.book"])

		const tracked = execFileSync("git", ["ls-files", "-z", "--", "docs-site", "examples"], {
			cwd: root,
			encoding: "utf8",
			maxBuffer: 64 * 1024 * 1024,
		})
			.split("\0")
			.filter((path) => path !== "" && !path.startsWith("docs-site/reference/"))
		// The walk reaches both places, so an empty result is not an empty walk.
		for (const prefix of ["docs-site/guide/", "examples/"]) {
			expect(tracked.some((path) => path.startsWith(prefix)), prefix).toBe(true)
		}

		const files = tracked.flatMap((path) => {
			const text = readFileSync(join(root, path), "utf8")
			return text.includes("\0") ? [] : [{ path, text }]
		})
		expect(parentsReads(files)).toEqual([])
	})
})

/** The error names G3c retires (X-4, B-1, `docs/architecture/error-names.md`), each as a whole word. */
const GONE_ERROR = new RegExp(
	`\\b(?:${[
		"PersistedStorageError",
		"MissingParentError",
		"ReplicationStorageError",
		"EventNotFoundError",
		"EventNotFoundInRemoteError",
		"BacklinkTagMismatchError",
		"EventTagMismatchError",
		"EventStoreSchemaPendingError",
		"PredicateEvaluationError",
		"BacklinkMigrationError",
		"ChainExecutionError",
		"MissingCausalParent",
		"InvalidBacklinkTag",
		"ContentAddressMismatch",
		"StoreRegistryMismatch",
		"ActorBacklinkMismatch",
		"AuthorMismatch",
		"RewriteEventMismatch",
		"RewriteQueryDiffers",
		"UnknownOperation",
	].join("|")})\\b`
)

/** Each line of `files` that names an error that is gone, as `path:line: text`. */
const goneErrors = (files: ReadonlyArray<{ readonly path: string; readonly text: string }>): Array<string> =>
	files.flatMap(({ path, text }) =>
		text.split("\n").flatMap((line, i) => (GONE_ERROR.test(line) ? [`${path}:${i + 1}: ${line.trim()}`] : []))
	)

describe("#495: the core's error names", () => {
	it("#495: no shipped source names an error that is gone", () => {
		// The matcher reports the planted lines and spares the new names (word boundaries), so an empty result below
		// is neither a matcher that matches nothing nor one that also matches a name that replaced an old one.
		expect(
			goneErrors([
				{
					path: "planted.ts",
					text: [
						"// a read fails with PersistedStorageError",
						"catchTag(\"MissingCausalParent\", recover)",
						"catchTag(\"CausalParentMissing\", recover)",
						"new ContentAddressMismatched({ requested, computed })",
					].join("\n"),
				},
			])
		).toEqual(["planted.ts:1: // a read fails with PersistedStorageError", 'planted.ts:2: catchTag("MissingCausalParent", recover)'])

		const tracked = execFileSync("git", ["ls-files", "-z", "--", "packages"], {
			cwd: root,
			encoding: "utf8",
			maxBuffer: 64 * 1024 * 1024,
		})
			.split("\0")
			.filter((path) => /^packages\/[^/]+\/src\//.test(path) && !/\/test\//.test(path) && !/\.test(?:\.types)?\.ts$/.test(path))
		// The walk reaches the packages that raise or name these errors, and the two stale comments' files.
		for (const prefix of ["packages/causalog/src/", "packages/sync/src/", "packages/api/src/", "packages/testing/src/conformance/"]) {
			expect(tracked.some((path) => path.startsWith(prefix)), prefix).toBe(true)
		}
		expect(tracked).toContain("packages/causalog/src/EventStoreMemory.ts")
		expect(tracked).toContain("packages/causalog/src/LocalOnly.ts")

		const files = tracked.flatMap((path) => {
			const text = readFileSync(join(root, path), "utf8")
			return text.includes("\0") ? [] : [{ path, text }]
		})
		expect(goneErrors(files)).toEqual([])
	})
})
