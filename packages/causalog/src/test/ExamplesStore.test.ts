/**
 * #619: every function of the core's store entries ("./memory", "./store", "./store/authoring", "./sync-ports")
 * has an example that compiles, every TypeScript block in the comments of their modules compiles, and every name
 * says since when it exists and how settled it is.
 *
 * The members and the blocks come from `node scripts/api-members.ts --package causalog --examples --json`
 * (#615), spawned once: no hand list of names. An example is a block whose nearest line above is
 * `**Example** (A title)` in the member's own comment; api-members type-checks each block as an application's
 * module, in memory, and gives its diagnostics. The tags are read with the TypeScript compiler from the comment
 * immediately above the declaration api-members names (`file`, `line`).
 *
 * `EventChain.ts` and `SyncPorts.ts` declare the "./sync-ports" names `@causalog/sync` re-exports; its criteria
 * (#620) ask the same of them: their blocks compile and their names are `@experimental`.
 */
import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join, relative, resolve } from "node:path"

import ts from "typescript"
import { describe, expect, it } from "vitest"

const root = resolve(import.meta.dirname, "../../../..")

interface Diagnostic {
	readonly message: string
	readonly code: number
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

/** The four entries the block covers; the root (#618) and "./internal" (not public) are not among them. */
const ENTRIES = ["./memory", "./store", "./store/authoring", "./sync-ports"] as const

/** Q-3: "./memory" and "./store" are settled, "./store/authoring" and "./sync-ports" are experimental. */
const stabilityOf = (entry: string): "public" | "experimental" =>
	entry === "./memory" || entry === "./store" ? "public" : "experimental"

/** The same path, relative to the root, whether the script gave it relative or absolute. */
const fromRoot = (file: string): string => relative(root, resolve(root, file)).split("\\").join("/")

let listing: Listing | undefined
/** The walk with the examples, run once for the three tests. */
const walk = (): Listing => {
	if (listing === undefined) {
		const run = spawnSync(
			process.execPath,
			[join(root, "scripts", "api-members.ts"), "--package", "causalog", "--examples", "--json"],
			{ cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }
		)
		expect(run.status, run.stderr).toBe(0)
		listing = JSON.parse(run.stdout) as Listing
	}
	return listing
}

/** The members of the four entries. */
const members = (): ReadonlyArray<Member> => {
	const all = walk().members.filter((m) => m.package === "causalog" && !m.internal)
	for (const entry of ENTRIES) expect(all.map((m) => m.entry)).toContain(entry)
	return all.filter((m) => (ENTRIES as ReadonlyArray<string>).includes(m.entry))
}

const label = (m: Member): string => `${m.entry} ${m.name}`

const describeBlock = (b: Block): string =>
	`${fromRoot(b.file)}:${b.line}: ${b.diagnostics.map((d) => d.message.split("\n")[0]).join("; ")}`

const sources = new Map<string, ts.SourceFile>()
const sourceOf = (file: string): ts.SourceFile => {
	const path = resolve(root, file)
	let sf = sources.get(path)
	if (sf === undefined) {
		sf = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true)
		sources.set(path, sf)
	}
	return sf
}

/** The outermost node that starts (its JSDoc excluded) on a 1-based line. */
const nodeAt = (sf: ts.SourceFile, line: number): ts.Node | undefined => {
	let found: ts.Node | undefined
	const visit = (node: ts.Node): void => {
		if (found !== undefined) return
		if (sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1 === line) {
			found = node
			return
		}
		ts.forEachChild(node, visit)
	}
	ts.forEachChild(sf, visit)
	return found
}

/** The module header: the `/** … *\/` comment a file starts with, if any. */
const headerOf = (sf: ts.SourceFile): ts.JSDoc | undefined => {
	const first = sf.statements[0]
	if (first === undefined) return undefined
	const doc = ts.getJSDocCommentsAndTags(first).filter(ts.isJSDoc)[0]
	return doc !== undefined && sf.text.slice(0, doc.getStart(sf)).trim() === "" ? doc : undefined
}

type Tag = { readonly name: string; readonly text: string }

const tagsIn = (doc: ts.JSDoc | undefined): ReadonlyArray<Tag> =>
	(doc?.tags ?? []).map((tag) => ({
		name: tag.tagName.text,
		text: (ts.getTextOfJSDocComment(tag.comment) ?? "").trim()
	}))

/**
 * The tags of a member's own comment: the one immediately above its declaration, never the module header. A
 * namespace that is a module (`export * as Verify from "./Verify.js"`) is declared by its file (line 1): its own
 * comment is that file's header.
 */
const tagsOf = (m: Member): ReadonlyArray<Tag> => {
	const sf = sourceOf(m.file)
	const header = headerOf(sf)
	const node = nodeAt(sf, m.line)
	if (node === undefined) return m.line === 1 ? tagsIn(header) : []
	const own = ts.getJSDocCommentsAndTags(node).filter(ts.isJSDoc).at(-1)
	return own === header ? [] : tagsIn(own)
}

describe("examples and tags on the core's store entries (#619)", () => {
	it.fails(
		"#619: every function of the core's store entries has an example",
		() => {
			const callable = members().filter((m) => m.callable)
			expect(callable.length).toBeGreaterThanOrEqual(50)
			const names = callable.map(label)
			for (const name of ["./memory Memory.layer", "./store Export.run", "./store Import.run", "./store Footprint.of"])
				expect(names).toContain(name)

			const without = callable
				.filter((m) => !(m.examples ?? []).some((b) => b.member !== null && b.diagnostics.length === 0))
				.map((m) => {
					const examples = m.examples ?? []
					return examples.length === 0
						? `${label(m)}: no example`
						: `${label(m)}: ${examples.map(describeBlock).join(" | ")}`
				})
			expect(without).toEqual([])
		},
		180_000
	)

	it.fails(
		"#619: every TypeScript block in the comments of the store entries' modules compiles",
		() => {
			const files = new Set(members().map((m) => fromRoot(m.file)))
			expect(files.size).toBeGreaterThanOrEqual(38)
			expect(files).toContain("packages/causalog/src/EventChain.ts")
			expect(files).toContain("packages/causalog/src/SyncPorts.ts")

			const blocks = (walk().blocks ?? []).filter((b) => files.has(fromRoot(b.file)))
			// Every fence in those files is one block api-members checked, module headers included.
			const fences = [...files].flatMap((file) =>
				readFileSync(resolve(root, file), "utf8")
					.split("\n")
					.flatMap((line, i) => (/^\s*\*\s*```(ts|typescript)\s*$/.test(line) ? [`${file}:${i + 1}`] : []))
			)
			expect(blocks.map((b) => `${fromRoot(b.file)}:${b.line}`).sort()).toEqual(fences.sort())

			expect(blocks.length).toBeGreaterThanOrEqual(50)
			expect(blocks.filter((b) => b.diagnostics.length > 0).map(describeBlock)).toEqual([])
		},
		180_000
	)

	it.fails(
		"#619: every name of the core's store entries says since when and how settled it is",
		() => {
			const all = members()
			expect(all.length).toBeGreaterThanOrEqual(260)

			const without = all.flatMap((m) => {
				const tags = tagsOf(m)
				const wanted = stabilityOf(m.entry)
				const other = wanted === "public" ? "experimental" : "public"
				const problems: Array<string> = []
				const since = tags.filter((t) => t.name === "since")
				if (since.length !== 1 || since[0]!.text !== "0.1.0") problems.push("no @since 0.1.0")
				if (tags.filter((t) => t.name === wanted).length !== 1) problems.push(`not @${wanted} once`)
				if (tags.some((t) => t.name === other)) problems.push(`@${other}`)
				return problems.length === 0 ? [] : [`${label(m)}: ${problems.join(", ")}`]
			})
			expect(without).toEqual([])
		},
		180_000
	)
})
