/**
 * Examples and tags on `@causalog/sync` (#620): every function of its three
 * entries (".", "./device", "./hub") shows itself in use in its own comment,
 * every TypeScript block in the comments of the files that declare its names
 * compiles, and every name says since when it exists and how settled it is.
 *
 * The members and the blocks come from `scripts/api-members.ts` (#615), never
 * from a hand list. The script is spawned, as the core's `ApiMembers.test.ts`
 * spawns it: no package's `tsconfig.json` can import a script from outside the
 * package. It runs for the core too, since the sync entries re-export names the
 * core declares (`EventChain.ts`, `SyncPorts.ts`), and the core's run is the one
 * that type-checks those files' blocks.
 *
 * Settled (`@public`) is what the numbered guide teaches, and it teaches no
 * sync: every name here is `@experimental`.
 */
import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { relative, resolve } from "node:path"

import { describe, expect, it } from "@effect/vitest"

const root = resolve(import.meta.dirname, "../../../..")

const PACKAGE = "@causalog/sync"
const ENTRIES: ReadonlyArray<string> = [".", "./device", "./hub"]

/** The walk spawns the compiler over two packages: generous, for CI's parallel run. */
const TIMEOUT = 180_000

interface Diagnostic {
	readonly message: string
	readonly line: number
}

interface Block {
	readonly package: string
	readonly file: string
	readonly line: number
	readonly member: string | null
	readonly diagnostics: ReadonlyArray<Diagnostic>
}

interface Member {
	readonly package: string
	readonly entry: string
	readonly name: string
	readonly kind: string
	readonly callable: boolean
	readonly internal: boolean
	readonly file: string
	readonly line: number
	readonly examples?: ReadonlyArray<Block>
}

interface Listing {
	readonly members: ReadonlyArray<Member>
	readonly blocks?: ReadonlyArray<Block>
}

/** The same path, relative to the root, whether the script gave it relative or absolute. */
const fromRoot = (file: string): string => relative(root, resolve(root, file)).split("\\").join("/")

/** `node scripts/api-members.ts --package causalog --package @causalog/sync --examples --json`, run once. */
let walk: Listing | undefined
const listing = (): Listing => {
	if (walk !== undefined) return walk
	const run = spawnSync(
		process.execPath,
		[resolve(root, "scripts", "api-members.ts"), "--package", "causalog", "--package", PACKAGE, "--examples", "--json"],
		{ cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }
	)
	expect(run.status, run.stderr).toBe(0)
	walk = JSON.parse(run.stdout) as Listing
	return walk
}

/** The members of the three entries. */
const members = (): ReadonlyArray<Member> =>
	listing().members.filter((m) => m.package === PACKAGE && !m.internal && ENTRIES.includes(m.entry))

const label = (m: Member): string => `${m.entry} ${m.name}`

/** Each declaring file's lines, read once. */
const sources = new Map<string, ReadonlyArray<string>>()

/**
 * The lines of a declaration's own `/** … *\/` comment: the last one above its line, with nothing but line
 * comments (`// eslint-disable-next-line …`) between them, as api-members finds a member's own comment. A
 * namespace an entry makes of a module (`export * as Sync from "./Sync.js"`) is declared by the module itself, on
 * its line 1: its comment is the module's header.
 */
const ownComment = (m: Member): ReadonlyArray<string> => {
	const file = resolve(root, m.file)
	let lines = sources.get(file)
	if (lines === undefined) {
		lines = readFileSync(file, "utf8").split("\n")
		sources.set(file, lines)
	}
	if (m.kind === "namespace" && m.line === 1) {
		const close = lines.findIndex((line) => line.includes("*/"))
		return /^\s*\/\*\*/.test(lines[0] ?? "") && close >= 0 ? lines.slice(0, close + 1) : []
	}
	let end = m.line - 2
	while (end >= 0 && /^\s*\/\//.test(lines[end]!)) end--
	if (end < 0 || !lines[end]!.trimEnd().endsWith("*/")) return []
	let start = end
	while (start >= 0 && !lines[start]!.includes("/**")) start--
	return start < 0 ? [] : lines.slice(start, end + 1)
}

/** A block tag on its own comment line: ` * @since 0.1.0`, ` * @experimental`. */
const hasTag = (comment: ReadonlyArray<string>, tag: RegExp): boolean =>
	comment.some((line) => new RegExp(`^\\s*(/\\*\\*|\\*)\\s*${tag.source}\\s*(\\*/)?\\s*$`).test(line))

describe("the examples and tags of @causalog/sync", () => {
	it.fails(
		"#620: every function of @causalog/sync has an example",
		() => {
			const callable = members().filter((m) => m.callable)
			const names = callable.map((m) => m.name)
			for (const name of [
				"Sync.layerHub",
				"Admission.make",
				"Quarantine.accept",
				"PushWorker.drainPending",
				"ReplicationStream.make",
				"StreamState.isFresh"
			])
				expect(names, name).toContain(name)

			const withoutOne = callable
				.filter((m) => !(m.examples ?? []).some((block) => block.diagnostics.length === 0))
				.map(label)
			expect(withoutOne).toEqual([])
			expect(callable.length).toBeGreaterThanOrEqual(70)
		},
		TIMEOUT
	)

	it.fails(
		"#620: every TypeScript block in the comments of the sync modules compiles",
		() => {
			const files = new Set(members().map((m) => fromRoot(m.file)))
			expect(files).toContain("packages/causalog/src/EventChain.ts")
			expect(files).toContain("packages/causalog/src/SyncPorts.ts")
			expect(files.size).toBeGreaterThanOrEqual(22)

			const blocks = (listing().blocks ?? []).filter((block) => files.has(fromRoot(block.file)))
			const failing = blocks
				.filter((block) => block.diagnostics.length > 0)
				.map(
					(block) =>
						`${fromRoot(block.file)}:${block.line}: ${block.diagnostics.map((d) => `(${d.line}) ${d.message}`).join("; ")}`
				)
			expect(failing).toEqual([])
			expect(blocks.length).toBeGreaterThanOrEqual(70)
		},
		TIMEOUT
	)

	it.fails(
		"#620: every name of @causalog/sync says since when and how settled it is",
		() => {
			const all = members()
			const withoutBoth = all
				.filter((m) => {
					const comment = ownComment(m)
					return !(
						hasTag(comment, /@since 0\.1\.0/) &&
						hasTag(comment, /@experimental/) &&
						!hasTag(comment, /@public/)
					)
				})
				.map(label)
			expect(withoutBoth).toEqual([])
			expect(all.length).toBeGreaterThanOrEqual(255)
		},
		TIMEOUT
	)
})
