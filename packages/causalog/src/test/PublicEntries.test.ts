/**
 * #368 (API G5): sync's public contract, read from the repository. The Api and atom packages take nothing from
 * `causalog/internal` (AP-15), the sync device's public names say "selection", not "scope" (SY-7), and the
 * vocabulary has the word (G5-6). Each matcher runs on planted text first, so an empty result is not a matcher that
 * matches nothing.
 */
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import * as AliasTableModule from "../AliasTable.js"
import * as Ancestors from "../Ancestors.js"
import * as AppendChecks from "../AppendChecks.js"
import * as BacklinkMigration from "../BacklinkMigration.js"
import * as DraftEventChain from "../DraftEventChain.js"
import * as EventHash from "../EventHash.js"
import * as EventRegistry from "../EventRegistry.js"
import * as EventStore from "../EventStore.js"
import * as FilterMatch from "../FilterMatch.js"
import * as LocalOnly from "../LocalOnly.js"
import * as PendingChains from "../PendingChains.js"
import * as ReducerSqlModule from "../ReducerSql.js"

const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: import.meta.dirname, encoding: "utf8" }).trim()

/** The git-tracked files under `prefixes`, as repository paths. */
const tracked = (...prefixes: ReadonlyArray<string>): Array<string> =>
	execFileSync("git", ["ls-files", "-z", "--", ...prefixes], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
		.split("\0")
		.filter((path) => path !== "")

interface SourceFile {
	readonly path: string
	readonly text: string
}

const read = (paths: ReadonlyArray<string>): Array<SourceFile> =>
	paths.map((path) => ({ path, text: readFileSync(join(root, path), "utf8") }))

/** Each line of `files` that matches `pattern`, as `path:line: text`. */
const linesMatching = (files: ReadonlyArray<SourceFile>, pattern: RegExp): Array<string> =>
	files.flatMap(({ path, text }) =>
		text.split("\n").flatMap((line, i) => (pattern.test(line) ? [`${path}:${i + 1}: ${line.trim()}`] : []))
	)

// ============================================================================
// C4: the Api and atom packages import nothing from causalog/internal
// ============================================================================

const FROM_INTERNAL = /from "causalog\/internal"/

describe("#368: the surfaces' imports", () => {
	it("#368: the Api and atom packages import nothing from causalog/internal", async () => {
		// The matcher reports a planted line.
		expect(
			linesMatching([{ path: "planted.ts", text: 'import { Effect } from "effect"\nimport { Footprint } from "causalog/internal"' }], FROM_INTERNAL)
		).toEqual(['planted.ts:2: import { Footprint } from "causalog/internal"'])

		const paths = tracked("packages/api/src", "packages/atom/src").filter((path) => path.endsWith(".ts"))
		// The walk reaches both packages and their tests, so an empty result is not an empty walk.
		for (const prefix of ["packages/api/src/", "packages/atom/src/", "packages/api/src/test/"]) {
			expect(paths.some((path) => path.startsWith(prefix)), prefix).toBe(true)
		}
		expect.soft(linesMatching(read(paths), FROM_INTERNAL)).toEqual([])

		// G5-1: what the Api took from causalog/internal has its home in causalog/store.
		const store = Object.keys(await import("../store.js"))
		expect(["ErrorCatalogue", "describeQuery", "Footprint", "QueryRegistry"].filter((name) => !store.includes(name))).toEqual([])
	})
})

// ============================================================================
// C8: no public name of the sync device says scope
// ============================================================================

/**
 * `text` with its comments and string literals blanked (newlines kept, so line numbers hold): what is left is
 * code, so a word in a comment or a log message is not an identifier.
 */
const codeOf = (text: string): string => {
	let out = ""
	let i = 0
	const blank = (s: string) => s.replace(/[^\n]/g, " ")
	while (i < text.length) {
		const c = text[i]!
		const next = text[i + 1]
		if (c === "/" && next === "/") {
			const end = text.indexOf("\n", i)
			const stop = end === -1 ? text.length : end
			out += blank(text.slice(i, stop))
			i = stop
		} else if (c === "/" && next === "*") {
			const end = text.indexOf("*/", i + 2)
			const stop = end === -1 ? text.length : end + 2
			out += blank(text.slice(i, stop))
			i = stop
		} else if (c === '"' || c === "'" || c === "`") {
			let j = i + 1
			while (j < text.length && text[j] !== c) j += text[j] === "\\" ? 2 : 1
			out += c + blank(text.slice(i + 1, j)) + (j < text.length ? c : "")
			i = j + 1
		} else {
			out += c
			i += 1
		}
	}
	return out
}

/** The device's old scope names (Effect's `Scope`, `scoped` and `forkScoped` are not among them). */
const SCOPE_NAME = /\b(?:Scope(?:State|Selector|Progress\w*)|scopeConvergedAt|readScope|writeScope|scopes)\b/

/** Each code line of `files` that names a scope, as `path:line: text`. */
const scopeNames = (files: ReadonlyArray<SourceFile>): Array<string> =>
	files.flatMap(({ path, text }) => {
		const lines = text.split("\n")
		return codeOf(text)
			.split("\n")
			.flatMap((code, i) => (SCOPE_NAME.test(code) ? [`${path}:${i + 1}: ${lines[i]!.trim()}`] : []))
	})

/** Whether `name` is exported from one of `files`: declared with `export`, or in an `export { … }` list. */
const exportsName = (files: ReadonlyArray<SourceFile>, name: string): boolean => {
	const declared = new RegExp(`^\\s*export\\s+(?:declare\\s+)?(?:const|let|function|interface|type|class)\\s+${name}\\b`, "m")
	const listed = new RegExp(`^\\s*export\\s+(?:type\\s+)?\\{[^}]*\\b${name}\\b[^}]*\\}`, "m")
	return files.some(({ text }) => {
		const code = codeOf(text)
		return declared.test(code) || listed.test(code)
	})
}

describe("#368: the device's words", () => {
	it("#368: no public name of the sync device says scope", () => {
		// The matcher reports the planted names, and neither Effect's scoped nor a comment.
		expect(
			scopeNames([
				{
					path: "planted.ts",
					text: [
						"export interface ScopeState {}",
						"const run = Effect.scoped(x)",
						"backend.readScope(key)",
						"// the scopes a device follows",
						'const label = "scopes"',
					].join("\n"),
				},
			])
		).toEqual(["planted.ts:1: export interface ScopeState {}", "planted.ts:3: backend.readScope(key)"])
		// A local of the same name is not an export.
		expect(exportsName([{ path: "planted.ts", text: "const convergedAt = 1\n// export const convergedAt" }], "convergedAt")).toBe(false)
		expect(exportsName([{ path: "planted.ts", text: "export const convergedAt = (s: S) => s" }], "convergedAt")).toBe(true)

		const paths = [
			...tracked("packages/sync/src").filter((path) => path.endsWith(".ts") && !path.startsWith("packages/sync/src/test/")),
			"packages/causalog/src/SyncPorts.ts",
		]
		// The walk reaches the device's modules.
		expect(paths).toContain("packages/sync/src/device/StreamState.ts")
		expect(paths).toContain("packages/sync/src/device/Replicator.ts")
		const files = read(paths)

		expect.soft(scopeNames(files)).toEqual([])
		expect({
			SelectionState: exportsName(files, "SelectionState"),
			SelectionProgress: exportsName(files, "SelectionProgress"),
			convergedAt: exportsName(files, "convergedAt"),
		}).toEqual({ SelectionState: true, SelectionProgress: true, convergedAt: true })
	})
})

// ============================================================================
// C9: the vocabulary names selection
// ============================================================================

/** The vocabulary table's rows, as their cells. */
const vocabularyRows = (text: string): Array<ReadonlyArray<string>> =>
	text
		.split("\n")
		.filter((line) => line.startsWith("|"))
		.map((line) =>
			line
				.slice(1, line.trimEnd().endsWith("|") ? line.trimEnd().length - 1 : undefined)
				.split("|")
				.map((cell) => cell.trim())
		)

describe("#368: the vocabulary", () => {
	it("#368: the vocabulary names selection", () => {
		const rows = vocabularyRows(readFileSync(join(root, "docs/decisions/2026-12-domains-and-vocabulary.md"), "utf8"))
		const termIs = (term: string) => (row: ReadonlyArray<string>) => row[0]!.split(",").some((t) => t.trim() === `**${term}**`)

		const cone = rows.find(termIs("cone"))
		expect(cone, "the cone row").toBeDefined()
		const selection = rows.find(termIs("selection"))
		expect({
			selectionRow: selection !== undefined,
			selectionRetiresScope: selection !== undefined && /\bscope\b/.test(selection[selection.length - 1]!),
			coneSaysSyncSelection: cone!.join(" | ").includes("sync selection"),
		}).toEqual({ selectionRow: true, selectionRetiresScope: true, coneSaysSyncSelection: false })
	})
})

// ============================================================================
// #435 (API G7c): causalog/store split by reader, with causalog/store/authoring
// ============================================================================

/**
 * The values the approved list (G7c-1) moves to `causalog/store/authoring`, each with the module that defines it.
 * `ghostTagOf` and `liveEventNodeSchema` are not here: they stop being exported (G7c-2).
 */
const MOVED: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
	["projectLayer", EventStore],
	["readerOf", EventStore],
	["writerOf", EventStore],
	["ReducerSql", ReducerSqlModule],
	["AliasTable", AliasTableModule],
	["ensureEmittable", AppendChecks],
	["isInputSlot", DraftEventChain],
	["isNodeRef", DraftEventChain],
	["filterMatcher", FilterMatch],
	["matchesPayload", FilterMatch],
	["windowContains", FilterMatch],
	["hashEvent", EventHash],
	["hashCanonical", EventHash],
	["canonicalStringify", EventHash],
	["CanonicalRefusal", EventHash],
	["EventIdSchema", EventHash],
	["EventIdString", EventHash],
	["EventTagSchema", EventRegistry],
	["backlinkTagMismatch", EventRegistry],
	["backlinkTargets", EventRegistry],
	["isOptionalBacklink", EventRegistry],
	["isRequiredFromNow", EventRegistry],
	["isUnionBacklink", EventRegistry],
	["backlinkMigrationsOf", BacklinkMigration],
	["selectPendingChains", PendingChains],
	["takeWithinBudget", PendingChains],
	["chainBounds", PendingChains],
	["resolveLocalOnlyTags", LocalOnly],
	["withAncestors", Ancestors],
]

/** The values `causalog/store` stops exporting: the moved ones, and the two no longer exported (G7c-2). */
const LEAVES_STORE: ReadonlyArray<string> = [...MOVED.map(([name]) => name), "ghostTagOf", "liveEventNodeSchema"]

describe("#435: the store entries", () => {
	it.fails("#435: causalog/store keeps what a user of a store needs", async () => {
		// The table is the list's 31 values, each defined where it is named.
		expect(new Set(LEAVES_STORE).size).toBe(31)
		for (const [name, home] of MOVED) expect(home[name], name).toBeDefined()

		const store = Object.keys(await import("../store.js"))
		// Controls: what a user of a store needs is still there, so the check below is not "the entry is empty".
		const kept = ["EventStoreReader", "Position", "DraftEventChain", "Export", "Import", "Sequenced", "makeLineageEventFilter", "ErrorCatalogue", "QueryRegistry"]
		expect(kept.filter((name) => !store.includes(name))).toEqual([])
		expect(LEAVES_STORE.filter((name) => store.includes(name))).toEqual([])
	})

	it.fails("#435: causalog/store/authoring holds the store author's kit", async () => {
		// A variable, so vite does not resolve the entry when it transforms this file (batch 2's N5).
		const specifier = "../store-authoring.js"
		// @ts-expect-error #435: not built yet
		const authoring = (await import(/* @vite-ignore */ specifier)) as typeof import("../store-authoring.js")
		const values = authoring as unknown as Record<string, unknown>

		// Each moved value is there, and is the defining module's own object.
		for (const [name, home] of MOVED) expect(values[name], name).toBe(home[name])
		// G7c-2: the two are exported nowhere; and one home per name: the reader service stays in causalog/store.
		const keys = Object.keys(authoring)
		expect(["ghostTagOf", "liveEventNodeSchema", "EventStoreReader"].filter((name) => keys.includes(name))).toEqual([])
	})
})
