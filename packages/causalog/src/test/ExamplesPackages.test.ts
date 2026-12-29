/**
 * #622: every function of the other published packages (the stores, the Api, atoms, OIDC, alchemy and JSON Logic)
 * has an example that compiles, every TypeScript block in the comments of their modules compiles, and every name
 * says since when it exists and how settled it is.
 *
 * The packages are found, not listed: every package under `packages/` with a public entry (an `exports` map), but
 * `causalog`, `@causalog/sync`, `@causalog/testing` and the `@causalog/projection*` packages, so a package added
 * later is covered without an edit. Their members and blocks come from
 * `node scripts/api-members.ts --package <name> ... --examples --json` (#615), spawned once: no hand list of names.
 * An example is a block whose nearest line above is `**Example** (A title)` in the member's own comment;
 * api-members type-checks each block as an application's module, in memory, and gives its diagnostics. The tags
 * are read with the TypeScript compiler from the comment immediately above the declaration api-members names
 * (`file`, `line`).
 *
 * Settled (`@public`) is what the numbered guide teaches: the roots of `@causalog/postgres`, `@causalog/sqlite`
 * and `@causalog/api`. Every other entry is `@experimental`.
 */
import { spawnSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join, relative, resolve } from "node:path"

import { describe, expect, it } from "@effect/vitest"
import ts from "typescript"

const root = resolve(import.meta.dirname, "../../../..")

/** The walk spawns the compiler over eight packages: generous, for CI's parallel run. */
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

/** The packages another issue covers: the core (#618), sync (#620), testing (#621) and the projections (Q-1). */
const covered = (name: string): boolean =>
	name === "causalog" ||
	name === "@causalog/sync" ||
	name === "@causalog/testing" ||
	name.startsWith("@causalog/projection")

/** Every package under `packages/` with a public entry, but those another issue covers. */
const packages = (): ReadonlyArray<string> =>
	readdirSync(join(root, "packages"), { withFileTypes: true })
		.filter((d) => d.isDirectory() && existsSync(join(root, "packages", d.name, "package.json")))
		.map(
			(d) =>
				JSON.parse(readFileSync(join(root, "packages", d.name, "package.json"), "utf8")) as {
					readonly name: string
					readonly exports?: unknown
				}
		)
		.filter((p) => p.exports !== undefined && !covered(p.name))
		.map((p) => p.name)
		.sort()

/** Q-3: the roots of the stores and the Api are settled, every other entry is experimental. */
const SETTLED: ReadonlyArray<string> = ["@causalog/postgres .", "@causalog/sqlite .", "@causalog/api ."]
const stabilityOf = (m: Member): "public" | "experimental" =>
	SETTLED.includes(`${m.package} ${m.entry}`) ? "public" : "experimental"

/** The same path, relative to the root, whether the script gave it relative or absolute. */
const fromRoot = (file: string): string => relative(root, resolve(root, file)).split("\\").join("/")

let listing: Listing | undefined
/** The walk with the examples, run once for the three tests. */
const walk = (): Listing => {
	if (listing === undefined) {
		const names = packages()
		for (const name of [
			"@causalog/postgres",
			"@causalog/sqlite",
			"@causalog/kv",
			"@causalog/api",
			"@causalog/atom",
			"@causalog/auth-oidc",
			"@causalog/alchemy",
			"json-logic-effect"
		])
			expect(names, name).toContain(name)
		const run = spawnSync(
			process.execPath,
			[
				join(root, "scripts", "api-members.ts"),
				...names.flatMap((name) => ["--package", name]),
				"--examples",
				"--json"
			],
			{ cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }
		)
		expect(run.status, run.stderr).toBe(0)
		listing = JSON.parse(run.stdout) as Listing
	}
	return listing
}

/** The members of the packages' non-internal entries. */
const members = (): ReadonlyArray<Member> => {
	const names = packages()
	return walk().members.filter((m) => names.includes(m.package) && !m.internal)
}

const label = (m: Member): string => `${m.package} ${m.entry} ${m.name}`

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
 * namespace that is a module (`export * as JsonLogic from "./namespace.js"`) is declared by its file (line 1): its
 * own comment is that file's header.
 */
const tagsOf = (m: Member): ReadonlyArray<Tag> => {
	const sf = sourceOf(m.file)
	const header = headerOf(sf)
	const node = nodeAt(sf, m.line)
	if (node === undefined) return m.line === 1 ? tagsIn(header) : []
	const own = ts.getJSDocCommentsAndTags(node).filter(ts.isJSDoc).at(-1)
	return own === header ? [] : tagsIn(own)
}

describe("examples and tags on the other packages (#622)", () => {
	it.fails(
		"#622: every function of the other packages has an example",
		() => {
			const callable = members().filter((m) => m.callable)
			expect(callable.length).toBeGreaterThanOrEqual(60)
			const names = callable.map(label)
			for (const name of [
				"@causalog/postgres . Postgres.layer",
				"@causalog/sqlite . Sqlite.layer",
				"@causalog/kv . Kv.layer",
				"@causalog/api . Api.make",
				"@causalog/alchemy ./Cloudflare serve",
				"json-logic-effect . JsonLogic.evaluate"
			])
				expect(names, name).toContain(name)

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
		TIMEOUT
	)

	it.fails(
		"#622: every TypeScript block in the comments of the other packages' modules compiles",
		() => {
			const files = new Set(members().map((m) => fromRoot(m.file)))
			expect(files.size).toBeGreaterThanOrEqual(30)

			const blocks = (walk().blocks ?? []).filter((b) => files.has(fromRoot(b.file)))
			// Every fence in those files is one block api-members checked, module headers included.
			const fences = [...files].flatMap((file) =>
				readFileSync(resolve(root, file), "utf8")
					.split("\n")
					.flatMap((line, i) => (/^\s*\*\s*```(ts|typescript)\s*$/.test(line) ? [`${file}:${i + 1}`] : []))
			)
			expect(blocks.map((b) => `${fromRoot(b.file)}:${b.line}`).sort()).toEqual(fences.sort())

			expect(blocks.length).toBeGreaterThanOrEqual(60)
			expect(blocks.filter((b) => b.diagnostics.length > 0).map(describeBlock)).toEqual([])
		},
		TIMEOUT
	)

	it.fails(
		"#622: every name of the other packages says since when and how settled it is",
		() => {
			const all = members()
			expect(all.length).toBeGreaterThanOrEqual(185)

			const without = all.flatMap((m) => {
				const tags = tagsOf(m)
				const wanted = stabilityOf(m)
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
		TIMEOUT
	)
})
