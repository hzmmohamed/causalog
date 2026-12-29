/**
 * #617 (DX-5, X-2): the guide's pages on refusals and errors, on imports and the glossary, and the check that no
 * public name uses a word the glossary retires.
 *
 * The pages are read as Markdown from `docs-site/guide/`, the sidebar from `docs-site/.vitepress/config.mts` as
 * text, and the public names from `node scripts/api-members.ts --json`, spawned as `ApiMembers.test.ts` spawns it
 * (no package's `tsconfig.json` can import a script from outside the package). The walk takes about 20 s, so it runs
 * once for the tests that read it, and those tests carry a timeout sized for CI.
 */
import { spawnSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"

import { describe, expect, it } from "@effect/vitest"

const root = resolve(import.meta.dirname, "../../../..")
const guideDir = join(root, "docs-site", "guide")

/** The api-members walk can take a minute on a loaded CI runner. */
const WALK_TIMEOUT = 180_000

interface Member {
	readonly package: string
	readonly entry: string
	readonly name: string
	readonly internal: boolean
}

/** `node scripts/api-members.ts --json`, run once. */
let walk: ReadonlyArray<Member> | undefined
const members = (): ReadonlyArray<Member> => {
	if (walk !== undefined) return walk
	const run = spawnSync(process.execPath, [join(root, "scripts", "api-members.ts"), "--json"], {
		cwd: root,
		encoding: "utf8",
		maxBuffer: 256 * 1024 * 1024,
	})
	expect(run.status, run.stderr).toBe(0)
	walk = (JSON.parse(run.stdout) as { readonly members: ReadonlyArray<Member> }).members
	return walk
}

/** A guide page's text; the test fails, naming the page, when it does not exist. */
const page = (name: string): string => {
	const path = join(guideDir, name)
	expect(existsSync(path), `docs-site/guide/${name} exists`).toBe(true)
	return readFileSync(path, "utf8")
}

/**
 * The links of the guide's sidebar: every `link: "…"` of `config.mts` outside its header (`nav: [ … ]`), the
 * sidebar's groups being the only other place the file writes links. Comment lines are skipped.
 */
const sidebarLinks = (): ReadonlySet<string> => {
	const text = readFileSync(join(root, "docs-site", ".vitepress", "config.mts"), "utf8")
	const navStart = text.indexOf("nav: [")
	const navEnd = navStart < 0 ? -1 : text.indexOf("]", navStart)
	const outsideNav = navStart < 0 ? text : text.slice(0, navStart) + text.slice(navEnd + 1)
	const code = outsideNav
		.split("\n")
		.filter((line) => !/^\s*\/\//.test(line))
		.join("\n")
	return new Set([...code.matchAll(/\blink:\s*"([^"]+)"/g)].map((m) => m[1]!))
}

/** A Markdown table: its header cells and its rows' cells, each cell trimmed. */
interface Table {
	readonly header: ReadonlyArray<string>
	readonly rows: ReadonlyArray<ReadonlyArray<string>>
}

const cellsOf = (line: string): Array<string> =>
	line
		.trim()
		.replace(/^\|/, "")
		.replace(/\|$/, "")
		.split(/(?<!\\)\|/)
		.map((cell) => cell.trim())

/** Every table of a page: a `|` line, then a `|---|` line, then its rows. */
const tablesOf = (text: string): Array<Table> => {
	const lines = text.split("\n")
	const tables: Array<Table> = []
	for (let i = 0; i + 1 < lines.length; i++) {
		if (!lines[i]!.trim().startsWith("|") || !/^\s*\|?\s*:?-{3,}/.test(lines[i + 1]!)) continue
		const header = cellsOf(lines[i]!)
		const rows: Array<Array<string>> = []
		let j = i + 2
		for (; j < lines.length && lines[j]!.trim().startsWith("|"); j++) rows.push(cellsOf(lines[j]!))
		tables.push({ header, rows })
		i = j - 1
	}
	return tables
}

/** The spans a text writes in backticks. */
const backticked = (text: string): Array<string> => [...text.matchAll(/`([^`]+)`/g)].map((m) => m[1]!)

/** The terms a cell writes in bold, backticks stripped, lower-cased. */
const boldTerms = (cell: string): Array<string> =>
	[...cell.matchAll(/\*\*([^*]+)\*\*/g)].map((m) => m[1]!.replace(/`/g, "").trim().toLowerCase())

/** A page's title: its frontmatter `title`, or else its first `# ` heading. */
const titleOf = (text: string): string | undefined => {
	const front = /^---\n([\s\S]*?)\n---/.exec(text)
	const fromFront = front === null ? undefined : /^title:\s*"?([^"\n]+?)"?\s*$/m.exec(front[1]!)?.[1]
	return fromFront ?? /^# (.+)$/m.exec(text)?.[1]?.trim()
}

// ── The retired-word matcher ─────────────────────────────────────────────────────────────────
//
// A name is split at `.`, `_` and `$`, and before each capital that starts a capitalised word (an uppercase letter
// followed by a lowercase one, after a letter or digit). So `SealedEventRegistry` is Sealed, Event, Registry;
// `scopeRoot` is scope, Root; `HTTPServer` is HTTP, Server; and an acronym stays with the word before it, so
// `GraphQL` is one word. A retired word (or phrase, its words in order) matches a run of whole words, case aside:
// `Scopes` and `telescope` are not `scope`.

const wordsOfName = (name: string): Array<string> =>
	name
		.split(/[._$]+|(?<=[A-Za-z0-9])(?=[A-Z][a-z])/)
		.filter((w) => w.length > 0)
		.map((w) => w.toLowerCase())

const wordsOfRetired = (retired: string): Array<string> =>
	retired
		.split(/[^A-Za-z0-9]+|(?<=[a-z0-9])(?=[A-Z])/)
		.filter((w) => w.length > 0)
		.map((w) => w.toLowerCase())

/** Each name that uses one of the retired words, as `name (word)`. */
const usesOfRetired = (names: ReadonlyArray<string>, retired: ReadonlyArray<string>): Array<string> => {
	const phrases = retired.map(wordsOfRetired).filter((p) => p.length > 0)
	return names.flatMap((name) => {
		const words = wordsOfName(name)
		const hit = phrases.find((p) =>
			words.some((_, i) => p.every((w, k) => words[i + k] === w))
		)
		return hit === undefined ? [] : [`${name} (${hit.join(" ")})`]
	})
}

/** The glossary's "Retired word | Use instead" table; the test fails when it has none. */
const retiredTable = (glossary: string): Table => {
	const found = tablesOf(glossary).filter(
		(t) =>
			t.header[0]?.toLowerCase() === "retired word" && t.header[1]?.toLowerCase() === "use instead"
	)
	expect(found.length, 'the glossary has a table headed "Retired word | Use instead"').toBeGreaterThanOrEqual(1)
	return { header: found[0]!.header, rows: found.flatMap((t) => t.rows) }
}

/**
 * The retired words a first cell lists: split at commas, semicolons, slashes and " or ", marks stripped. Each item
 * keeps its whole text, and the matcher takes all of its words as one phrase. So a cell "`group` (the registry's
 * label)" retires group in that sense only: it matches a name only if the name holds the whole phrase, and
 * `Combine.GroupWrite` does not. A bare "group" would match it.
 */
const retiredWordsOf = (cell: string): Array<string> =>
	cell
		.split(/,|;|\/|\bor\b/)
		.map((w) => w.replace(/[`*"“”']/g, "").trim().toLowerCase())
		.filter((w) => w.length > 0)

describe("#617: the guide pages", () => {
	it.fails("#617: the refusals page names every expected error", () => {
		const catalogue = readFileSync(join(root, "api", "errors.md"), "utf8")
		const expected = [...catalogue.matchAll(/^\| `([A-Za-z0-9]+)` \| expected \|/gm)].map((m) => m[1]!)
		expect(expected.length).toBeGreaterThanOrEqual(63)

		const text = page("errors.md")
		expect(titleOf(text)).toBe("Refusals and errors")

		// Each tag in backticks, under a `## ` heading; the tags sit under at least three of them.
		const sections = text.split(/^(?=## )/m).slice(1)
		const headingOf = new Map<string, string>()
		for (const s of sections) {
			const heading = s.split("\n")[0]!.replace(/^## /, "").trim()
			for (const span of backticked(s)) if (!headingOf.has(span)) headingOf.set(span, heading)
		}
		expect(expected.filter((tag) => !headingOf.has(tag)), "expected tags not on the page under a ## heading").toEqual([])
		const headings = new Set(expected.map((tag) => headingOf.get(tag)!))
		expect(headings.size, `the headings the tags sit under: ${[...headings].join(" · ")}`).toBeGreaterThanOrEqual(3)

		expect(sidebarLinks().has("/guide/errors"), "the guide's sidebar links /guide/errors").toBe(true)
	})

	it.fails(
		"#617: the imports page has a row for every entry point",
		() => {
			// Every published package's subpaths but `./package.json`. A pattern subpath (the type-only `./types/*`)
			// is an entry too: its row says internal, and one row may name all of them; it has no members, so its row
			// writes no names. The count of the other subpaths is 33 on main.
			const entries: Array<{ readonly pkg: string; readonly entry: string; readonly specifier: string }> = []
			const patterns: Array<string> = []
			for (const dir of readdirSync(join(root, "packages"), { withFileTypes: true })) {
				const file = join(root, "packages", dir.name, "package.json")
				if (!dir.isDirectory() || !existsSync(file)) continue
				const pkg = JSON.parse(readFileSync(file, "utf8")) as {
					readonly name: string
					readonly private?: boolean
					readonly exports?: Record<string, unknown>
				}
				if (pkg.private === true || pkg.exports === undefined) continue
				for (const entry of Object.keys(pkg.exports)) {
					if (entry === "./package.json") continue
					if (entry.includes("*")) {
						patterns.push(pkg.name + entry.slice(1))
						continue
					}
					entries.push({ pkg: pkg.name, entry, specifier: pkg.name + entry.slice(1) })
				}
			}
			expect(entries.length).toBeGreaterThanOrEqual(33)

			const tables = tablesOf(page("imports.md"))
			const listed = members()
			const internalEntry = (pkg: string, entry: string): boolean =>
				listed.some((m) => m.package === pkg && m.entry === entry && m.internal)
			const namesOf = (pkg: string, entry: string): ReadonlySet<string> =>
				new Set(listed.filter((m) => m.package === pkg && m.entry === entry).map((m) => m.name))

			const missing: Array<string> = []
			const unmarked: Array<string> = []
			const notMembers: Array<string> = []
			let names = 0
			const saysInternal = (r: ReadonlyArray<string>): boolean =>
				/\binternal\b/i.test(r.join(" | ").replace(/`[^`]*`/g, ""))
			for (const specifier of patterns) {
				const rows = tables.flatMap((t) => t.rows.filter((r) => r.some((cell) => backticked(cell).includes(specifier))))
				if (rows.length === 0) missing.push(specifier)
				else if (!rows.some(saysInternal)) unmarked.push(specifier)
			}
			for (const { pkg, entry, specifier } of entries) {
				const rows = tables.flatMap((t) =>
					t.rows.filter((r) => r.some((cell) => backticked(cell).includes(specifier))).map((r) => ({ t, r }))
				)
				if (rows.length === 0) {
					missing.push(specifier)
					continue
				}
				if (internalEntry(pkg, entry) && !rows.some(({ r }) => saysInternal(r))) unmarked.push(specifier)
				const own = namesOf(pkg, entry)
				for (const { t, r } of rows) {
					const column = t.header.findIndex((h) => /\bnames?\b/i.test(h))
					if (column < 0) continue
					for (const span of backticked(r[column] ?? "")) {
						const name = span.replace(/\(\)$/, "")
						names++
						if (!own.has(name)) notMembers.push(`${specifier}: ${name}`)
					}
				}
			}
			expect(missing, "entry points with no row naming their specifier").toEqual([])
			expect(unmarked, "internal entry points whose row does not say internal").toEqual([])
			expect(notMembers, "names in a row's names column that are not members of its entry").toEqual([])
			expect(names, "names the page writes in its rows' names column").toBeGreaterThanOrEqual(30)

			expect(sidebarLinks().has("/guide/imports"), "the guide's sidebar links /guide/imports").toBe(true)
		},
		WALK_TIMEOUT
	)

	it.fails("#617: the glossary holds every decided term", () => {
		const decision = readFileSync(join(root, "docs", "decisions", "2026-12-domains-and-vocabulary.md"), "utf8")
		const vocabulary = tablesOf(decision).find(
			(t) => t.header[0] === "Term" && t.header[1] === "Meaning" && /retired/i.test(t.header[2] ?? "")
		)
		expect(vocabulary, "the decision's vocabulary table").toBeDefined()
		expect(vocabulary!.rows.length).toBeGreaterThanOrEqual(44)
		const decided = vocabulary!.rows.flatMap((r) => boldTerms(r[0] ?? ""))
		expect(decided.length).toBeGreaterThanOrEqual(44)

		const glossary = page("glossary.md")
		// An entry is a term in bold in the first column of one of the glossary's tables, or a heading.
		const entries = new Set([
			...tablesOf(glossary).flatMap((t) => t.rows.flatMap((r) => boldTerms(r[0] ?? ""))),
			...[...glossary.matchAll(/^#{2,4} (.+)$/gm)].map((m) => m[1]!.replace(/[`*]/g, "").trim().toLowerCase()),
		])
		expect(decided.filter((term) => !entries.has(term)), "decided terms the glossary has no entry for").toEqual([])

		const retired = retiredTable(glossary).rows.flatMap((r) => retiredWordsOf(r[0] ?? ""))
		for (const word of ["sealed", "scope", "ghost", "graph"]) expect(retired, `a retired-word row for ${word}`).toContain(word)

		expect(sidebarLinks().has("/guide/glossary"), "the guide's sidebar links /guide/glossary").toBe(true)
	})

	it.fails(
		"#617: no public name uses a retired word",
		() => {
			// The matcher reports planted names and spares a retired word inside another word, so an empty result
			// below is not a matcher that matches nothing.
			expect(
				usesOfRetired(
					["SealedEventRegistry", "GhostNode", "scopeRoot", "Scopes", "GraphQL", "telescope"],
					["sealed", "scope", "ghost", "graph"]
				)
			).toEqual(["SealedEventRegistry (sealed)", "GhostNode (ghost)", "scopeRoot (scope)"])

			const retired = retiredTable(page("glossary.md")).rows.flatMap((r) => retiredWordsOf(r[0] ?? ""))
			expect(retired.length).toBeGreaterThanOrEqual(4)

			const names = [...new Set(members().filter((m) => !m.internal).map((m) => m.name))]
			expect(names.length, "the names the walk lists").toBeGreaterThanOrEqual(1_700)
			expect(usesOfRetired(names, retired), "public names that use a retired word").toEqual([])
		},
		WALK_TIMEOUT
	)

	it("#617: the guide keeps its Changing an event section and its Stories page", () => {
		expect(page("events.md")).toMatch(/^## Changing an event\s*$/m)
		page("stories.md")
		const links = sidebarLinks()
		expect(links.has("/guide/events"), "the guide's sidebar links /guide/events").toBe(true)
		expect(links.has("/guide/stories"), "the guide's sidebar links /guide/stories").toBe(true)
	})
})
