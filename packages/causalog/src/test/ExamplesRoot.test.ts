/**
 * #618: every function of the core's root entry and of its kit (`Model.kit`) has an example that compiles, every
 * TypeScript block in the comments of the root entry's modules compiles, and every name says since when it exists
 * and how settled it is.
 *
 * The members and the blocks come from `node scripts/api-members.ts --package causalog --examples --json` (#615),
 * spawned once: no hand list of names. The kit's members are listed as `kit.<path>`. An example is a block whose
 * nearest line above is `**Example** (A title)` in the member's own comment; api-members type-checks each block as
 * an application's module, in memory, and gives its diagnostics. The tags are read with the TypeScript compiler
 * from the comment immediately above the declaration api-members names (`file`, `line`).
 *
 * The root entry is settled (Q-3): every name of it is `@public`, none `@experimental`.
 */
import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join, relative, resolve } from "node:path"

import { describe, expect, it } from "@effect/vitest"
import ts from "typescript"

const root = resolve(import.meta.dirname, "../../../..")

/** The walk spawns the compiler over the core: generous, for CI's parallel run. */
const TIMEOUT = 180_000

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

/** The members of causalog's "." entry, the kit's (`kit.<path>`) included. */
const members = (): ReadonlyArray<Member> =>
	walk().members.filter((m) => m.package === "causalog" && m.entry === "." && !m.internal)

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
 * The tags of a member's own comment: the last `/** … *\/` above its declaration, with nothing but line comments
 * (`// eslint-disable-next-line …`) between them, as api-members finds it. A module's header, a blank line above a
 * declaration with no comment of its own, is nobody's; the first declaration of a file with no header owns the
 * comment it starts with. A namespace that is a module (`export * as Registry from "./Registry.js"`) is declared by
 * its file (line 1): its own comment is that file's header.
 */
const tagsOf = (m: Member): ReadonlyArray<Tag> => {
	const sf = sourceOf(m.file)
	if (m.kind === "namespace" && m.line === 1) return tagsIn(headerOf(sf))
	const node = nodeAt(sf, m.line)
	if (node === undefined) return []
	const own = ts.getJSDocCommentsAndTags(node).filter(ts.isJSDoc).at(-1)
	if (own === undefined) return []
	const between = sf.text.slice(own.end, node.getStart(sf)).split("\n")
	return between.slice(1, -1).every((line) => /^\s*\/\//.test(line)) ? tagsIn(own) : []
}

describe("examples and tags on the core's root entry and its kit (#618)", () => {
	it.fails(
		"#618: every function of the core's root entry and its kit has an example",
		() => {
			const callable = members().filter((m) => m.callable)
			expect(callable.length).toBeGreaterThanOrEqual(80)
			expect(callable.filter((m) => m.name.startsWith("kit.")).length).toBeGreaterThanOrEqual(16)
			const names = callable.map((m) => m.name)
			for (const name of [
				"Queries.run",
				"Commands.run",
				"Model.kit",
				"Model.make",
				"Registry.define",
				"Actor.provide",
				"kit.Query.make",
				"kit.Filter.tag",
				"kit.Requirement.make",
				"kit.Rule.always"
			])
				expect(names, name).toContain(name)

			const without = callable.flatMap((m) => {
				const examples = m.examples ?? []
				if (examples.length === 0) return [`${m.name}: no example`]
				const failing = examples.filter((b) => b.diagnostics.length > 0)
				return failing.length === 0 ? [] : [`${m.name}: ${failing.map(describeBlock).join(" | ")}`]
			})
			expect(without).toEqual([])
		},
		TIMEOUT
	)

	it.fails(
		"#618: every TypeScript block in the comments of the root entry's modules compiles",
		() => {
			const files = new Set(members().map((m) => fromRoot(m.file)))
			expect(files.size).toBeGreaterThanOrEqual(33)
			for (const file of ["packages/causalog/src/Registry.ts", "packages/causalog/src/RegistryDefine.ts"])
				expect(files).toContain(file)

			const blocks = (walk().blocks ?? []).filter((b) => files.has(fromRoot(b.file)))
			// Every fence in those files is one block api-members checked, module headers included.
			const fences = [...files].flatMap((file) =>
				readFileSync(resolve(root, file), "utf8")
					.split("\n")
					.flatMap((line, i) => (/^\s*\*\s*```(ts|typescript)\s*$/.test(line) ? [`${file}:${i + 1}`] : []))
			)
			expect(blocks.map((b) => `${fromRoot(b.file)}:${b.line}`).sort()).toEqual(fences.sort())

			expect(blocks.length).toBeGreaterThanOrEqual(80)
			expect(blocks.filter((b) => b.diagnostics.length > 0).map(describeBlock)).toEqual([])
		},
		TIMEOUT
	)

	it.fails(
		"#618: every name of the core's root entry says since when and how settled it is",
		() => {
			const all = members()
			expect(all.length).toBeGreaterThanOrEqual(300)
			expect(all.filter((m) => m.name.startsWith("kit.")).length).toBeGreaterThanOrEqual(16)

			const without = all.flatMap((m) => {
				const tags = tagsOf(m)
				const problems: Array<string> = []
				const since = tags.filter((t) => t.name === "since")
				if (since.length !== 1 || since[0]!.text !== "0.1.0") problems.push("no @since 0.1.0")
				if (tags.filter((t) => t.name === "public").length !== 1) problems.push("not @public once")
				if (tags.some((t) => t.name === "experimental")) problems.push("@experimental")
				return problems.length === 0 ? [] : [`${m.name}: ${problems.join(", ")}`]
			})
			expect(without).toEqual([])
		},
		TIMEOUT
	)
})
