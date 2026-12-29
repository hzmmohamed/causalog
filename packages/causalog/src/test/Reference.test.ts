/**
 * The reference pages the docs site generates (`node scripts/docs-site.ts
 * reference`, into `docs-site/reference/`): one page per entry point, with a
 * section per public member (its signature, its comment and its examples),
 * built from the source and the member list (`scripts/api-members.ts --json`,
 * #615), and the index and sidebar that list the pages.
 *
 * Both scripts are spawned, as `ErrorNames.test.ts` spawns `docs-site.ts`: no
 * package's `tsconfig.json` can import a script from outside the package. The
 * package's files run one at a time (`fileParallelism: false`), so the
 * generator never runs here while `ErrorNames.test.ts` reads its output.
 *
 * A member's section, as these tests read it: a heading whose text is the
 * member's name in backticks (`` ## `Queries.run` ``, at any level, with an
 * optional `{#anchor}`), up to the next heading of the same or a higher level.
 * Headings inside fenced blocks are not headings.
 */
import { spawnSync } from "node:child_process"
import { readdirSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"

import { describe, expect, it } from "@effect/vitest"

const root = resolve(import.meta.dirname, "../../../..")
const referenceDir = join(root, "docs-site", "reference")

interface Member {
	readonly package: string
	readonly entry: string
	readonly name: string
	readonly kind: string
	readonly callable: boolean
	readonly internal: boolean
	readonly file: string
	readonly line: number
}

/** Runs `node scripts/<script> <args>` from the root; it must exit 0. */
const run = (script: string, args: ReadonlyArray<string>): string => {
	const result = spawnSync(process.execPath, [join(root, "scripts", script), ...args], {
		cwd: root,
		encoding: "utf8",
		maxBuffer: 256 * 1024 * 1024
	})
	expect(result.status, `${script} ${args.join(" ")}: ${result.stderr}`).toBe(0)
	return result.stdout
}

/** The member list (`api-members.ts --json`), run once for the tests that read it. */
let walk: ReadonlyArray<Member> | undefined
const members = (): ReadonlyArray<Member> =>
	(walk ??= (JSON.parse(run("api-members.ts", ["--json"])) as { readonly members: ReadonlyArray<Member> }).members)

/** `docs-site.ts reference`, run once; every file it wrote, by name, read as soon as it exits. */
let generated: ReadonlyMap<string, string> | undefined
const reference = (): ReadonlyMap<string, string> => {
	if (generated !== undefined) return generated
	run("docs-site.ts", ["reference"])
	generated = new Map(
		readdirSync(referenceDir)
			.sort()
			.map((file) => [file, readFileSync(join(referenceDir, file), "utf8")] as const)
	)
	return generated
}

const page = (file: string): string => {
	const text = reference().get(file)
	expect(text, `no page ${file} under docs-site/reference/`).toBeDefined()
	return text!
}

/** The page of an entry point: `causalog` "." is causalog.md, `@causalog/sync` "./hub" causalog-sync-hub.md. */
const pageOf = (pkg: string, entry: string): string =>
	`${pkg.replace(/^@/, "").replace(/\//g, "-")}${entry === "." ? "" : `-${entry.slice(2).replace(/\//g, "-")}`}.md`

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([\w-]*)/

interface Heading {
	readonly level: number
	readonly text: string
	readonly line: number
}

interface Block {
	readonly lang: string
	readonly code: string
}

/** A page's headings, fenced blocks skipped; a trailing `{#anchor}` is not part of the text. */
const headingsOf = (lines: ReadonlyArray<string>): ReadonlyArray<Heading> => {
	const headings: Array<Heading> = []
	let fence: string | undefined
	lines.forEach((line, index) => {
		const open = FENCE.exec(line)
		if (fence !== undefined) {
			if (open !== null && open[1]![0] === fence[0] && open[1]!.length >= fence.length && open[2] === "")
				fence = undefined
			return
		}
		if (open !== null) {
			fence = open[1]!
			return
		}
		const heading = /^ {0,3}(#{1,6})\s+(.*?)\s*(?:\{#[^}]*\})?\s*$/.exec(line)
		if (heading !== null) headings.push({ level: heading[1]!.length, text: heading[2]!, line: index })
	})
	return headings
}

/** The fenced blocks of a piece of Markdown, with their language. */
const blocksOf = (text: string): ReadonlyArray<Block> => {
	const blocks: Array<Block> = []
	let open: { readonly fence: string; readonly lang: string; readonly lines: Array<string> } | undefined
	for (const line of text.split("\n")) {
		const fence = FENCE.exec(line)
		if (open === undefined) {
			if (fence !== null) open = { fence: fence[1]!, lang: fence[2]!, lines: [] }
		} else if (fence !== null && fence[1]![0] === open.fence[0] && fence[1]!.length >= open.fence.length && fence[2] === "") {
			blocks.push({ lang: open.lang, code: open.lines.join("\n") })
			open = undefined
		} else open.lines.push(line)
	}
	return blocks
}

const tsBlocks = (text: string): ReadonlyArray<string> =>
	blocksOf(text)
		.filter((block) => block.lang === "ts" || block.lang === "typescript")
		.map((block) => block.code)

/** The headings of a page written as a name in backticks, by that name. */
const memberHeadings = (text: string): ReadonlyArray<string> =>
	headingsOf(text.split("\n")).flatMap((h) => {
		const name = /^`([^`]+)`$/.exec(h.text)?.[1]
		return name === undefined ? [] : [name]
	})

/** A member's section: its heading, which must be the only one with its name, up to the next of its level or higher. */
const sectionOf = (text: string, name: string): string => {
	const lines = text.split("\n")
	const headings = headingsOf(lines)
	const own = headings.filter((h) => h.text === `\`${name}\``)
	expect(own.length, `headings \`${name}\``).toBe(1)
	const start = own[0]!
	const next = headings.find((h) => h.line > start.line && h.level <= start.level)
	return lines.slice(start.line, next?.line ?? lines.length).join("\n")
}

/** Text as a reader sees it: the entities a generator writes for `<`, `>`, `&` and quotes decoded, whitespace collapsed. */
const plain = (text: string): string =>
	text
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&#0*39;|&apos;/g, "'")
		.replace(/&amp;/g, "&")
		.replace(/\\</g, "<")
		.replace(/\s+/g, " ")

/** Each package's directory under `packages/`, by its name. */
const packageDirs = (): ReadonlyMap<string, string> =>
	new Map(
		readdirSync(join(root, "packages"), { withFileTypes: true })
			.filter((dirent) => dirent.isDirectory())
			.flatMap((dirent) => {
				try {
					const manifest = JSON.parse(readFileSync(join(root, "packages", dirent.name, "package.json"), "utf8")) as {
						readonly name?: string
					}
					return manifest.name === undefined ? [] : [[manifest.name, dirent.name] as const]
				} catch {
					return []
				}
			})
	)

/** Every entry section of every API report: its package, entry, source module and page, internal entries included. */
const reportEntries = (): ReadonlyArray<{
	readonly pkg: string
	readonly entry: string
	readonly source: string
	readonly page: string
}> =>
	readdirSync(join(root, "api"))
		.filter((file) => file.endsWith(".api.md"))
		.sort()
		.flatMap((file) => {
			const text = readFileSync(join(root, "api", file), "utf8")
			const pkg = /^# API report: `([^`]+)`/m.exec(text)?.[1] ?? ""
			return text
				.split(/^(?=## )/m)
				.flatMap((part) => {
					const entry = /^## `(\.[^`]*)`/.exec(part)?.[1]
					if (entry === undefined) return []
					const source = /^Source: `([^`]+)`/m.exec(part)?.[1] ?? ""
					return [{ pkg, entry, source, page: pageOf(pkg, entry) }]
				})
		})

describe("the reference pages", () => {
	it(
		"#616: the reference has a section for every public member",
		() => {
			const listed = members().filter((m) => !m.internal)
			const missing: Array<string> = []
			const doubled: Array<string> = []
			let total = 0
			const byPage = new Map<string, Array<Member>>()
			for (const m of listed) {
				const file = pageOf(m.package, m.entry)
				byPage.set(file, [...(byPage.get(file) ?? []), m])
			}
			for (const [file, onPage] of byPage) {
				const headings = memberHeadings(page(file))
				for (const m of onPage) {
					const count = headings.filter((h) => h === m.name).length
					if (count === 0) missing.push(`${file}: ${m.name}`)
					else if (count > 1) doubled.push(`${file}: ${m.name} (${count})`)
					else total++
				}
			}
			// The pages named in the block, and members from the namespaces and the kit.
			expect([...byPage.keys()]).toEqual(
				expect.arrayContaining(["causalog.md", "causalog-sync-hub.md", "causalog-alchemy-Cloudflare.md"])
			)
			expect(listed.map((m) => `${m.package} ${m.entry} ${m.name}`)).toEqual(
				expect.arrayContaining(["causalog . Queries.run", "causalog . kit.Id", "@causalog/sync ./hub Sync.layerHub"])
			)
			expect(missing).toEqual([])
			expect(doubled).toEqual([])
			expect(total).toBeGreaterThanOrEqual(1_700)
		},
		180_000
	)

	it(
		"#616: a member's section shows its signature, its comment and its examples",
		() => {
			// `Registry.define`: its signature, its comment's first sentence and the block of its comment.
			const define = sectionOf(page("causalog.md"), "Registry.define")
			const defineBlocks = tsBlocks(define)
			expect(defineBlocks.filter((code) => code.includes("define") && code.includes("DomainsDefinition"))).not.toEqual([])
			expect(plain(define)).toContain("A model's events, as one literal grouped by domain")
			expect(defineBlocks.filter((code) => code.includes("Registry.define({") && code.includes("DepotOpened"))).not.toEqual(
				[]
			)

			// `serve` of `@causalog/alchemy/Cloudflare`: the same, its signature a block apart from its comment's.
			const serve = sectionOf(page("causalog-alchemy-Cloudflare.md"), "serve")
			const serveBlocks = tsBlocks(serve)
			expect(serveBlocks.filter((code) => code.includes("serve") && !code.includes("CausalogCloudflare."))).not.toEqual([])
			expect(plain(serve)).toContain("The generated surfaces of `api` on one Worker `fetch`")
			expect(serveBlocks.filter((code) => code.includes("CausalogCloudflare.serve"))).not.toEqual([])

			// A class shows its constructor's fields, never `typeof` itself.
			const fields: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
				["EventNotFound", ["id"]],
				["QueryBoundExceeded", ["query", "bound"]],
				["Registry.RegistryInvalid", ["problems"]]
			]
			for (const [name, names] of fields) {
				const code = tsBlocks(sectionOf(page("causalog.md"), name)).join("\n")
				for (const field of names) expect(code, `${name}'s field ${field}`).toMatch(new RegExp(`\\b${field}\\??\\s*:`))
			}
			const classes = members().filter((m) => m.package === "causalog" && m.entry === "." && m.kind === "class")
			expect(classes.length).toBeGreaterThan(30)
			const corePage = page("causalog.md")
			const typeofItself = classes.filter((m) => {
				const short = m.name.split(".").at(-1)!
				return new RegExp(`typeof\\s+(?:[\\w$]+\\.)*${short}\\b`).test(sectionOf(corePage, m.name))
			})
			expect(typeofItself.map((m) => m.name)).toEqual([])
		},
		180_000
	)

	it(
		"#616: an entry's page is generated from the comments, not copied from the report",
		() => {
			const dirs = packageDirs()
			const entries = reportEntries()
			expect(entries.length).toBe(33)
			const copied: Array<string> = []
			const unsourced: Array<string> = []
			for (const { pkg, source, page: file } of entries) {
				const text = page(file)
				if (text.includes("| Name | Kind | Source |")) copied.push(file)
				const dir = dirs.get(pkg)
				expect(dir, `no directory for ${pkg}`).toBeDefined()
				expect(source, `no source module for ${file}`).toMatch(/^src\//)
				const module = `packages/${dir}/${source}`
				const note = text.split("\n").filter((line) => line.includes("Generated from"))
				if (!note.some((line) => line.includes(module) && !line.includes(".api.md")))
					unsourced.push(`${file}: ${module}`)
			}
			expect(copied).toEqual([])
			expect(unsourced).toEqual([])

			// The core's root page carries the error catalogue's rows, or links the errors page for them.
			const report = readFileSync(join(root, "api", "causalog.api.md"), "utf8")
			const catalogue = report.slice(report.indexOf("\n## Error catalogue"))
			const rows = [...catalogue.matchAll(/^\| `([^`]+)` \|/gm)].map((row) => row[1]!)
			expect(rows.length).toBeGreaterThan(50)
			const corePage = page("causalog.md")
			const linksErrors = /\]\((?:\.\/|\/reference\/)errors(?:\.md)?(?:#[^)]*)?\)/.test(corePage)
			if (!linksErrors) expect(rows.filter((tag) => !corePage.includes(`\`${tag}\``))).toEqual([])
		},
		180_000
	)

	it(
		"#616: the reference index and sidebar list a page for every entry and the errors page",
		() => {
			const files = [...reference().keys()]
			const pages = files.filter((file) => file.endsWith(".md") && file !== "index.md")
			const index = page("index.md")
			const sidebar = JSON.parse(page("sidebar.json")) as ReadonlyArray<{
				readonly text: string
				readonly items: ReadonlyArray<{ readonly text: string; readonly link: string }>
			}>
			const links = new Set(sidebar.flatMap((s) => s.items.map((item) => item.link)))

			const base = (file: string) => file.replace(/\.md$/, "")
			const notInIndex = pages.filter(
				(file) => ![`](./${base(file)})`, `](./${file})`, `](/reference/${base(file)})`].some((l) => index.includes(l))
			)
			expect(notInIndex).toEqual([])
			expect(pages.filter((file) => !links.has(`/reference/${base(file)}`))).toEqual([])

			expect(sidebar.map((s) => s.text)).toEqual(expect.arrayContaining(["Packages", "Errors", "Specifications"]))
			expect(files).toContain("errors.md")

			// One page per entry section of each report, internal entries included.
			const entries = reportEntries()
			expect(entries.length).toBe(33)
			expect(entries.map((e) => e.page).filter((file) => !pages.includes(file))).toEqual([])
			const specs = readdirSync(join(root, "docs", "spec")).filter((file) => file.endsWith(".md"))
			// 33 entry pages, the errors page and the specs: 36 on main.
			expect(pages.length).toBe(entries.length + 1 + specs.length)
		},
		180_000
	)
})

describe("the reference's rendering", () => {
	it(
		"no signature names a path of the machine that built the site",
		() => {
			const leaked = [...reference()]
				.filter(([file]) => file.endsWith(".md"))
				.flatMap(([file, text]) => (text.includes('import("/') || text.includes(root) ? [file] : []))
			expect(leaked).toEqual([])
		},
		180_000
	)

	it(
		"a comment's indented code block stays code: its `=>` and `<` are not escaped",
		() => {
			const model = sectionOf(page("causalog.md"), "Model")
			expect(model).toContain("    fold: (f) => f.count(),")
			const registry = sectionOf(page("causalog-store.md"), "QueryRegistry")
			expect(registry).toContain('    type P = QueryRegistry.ParamsOf<typeof queries, "OpenLoans">')
			expect(`${model}\n${registry}`).not.toMatch(/^ {4}.*&(gt|lt);/m)
		},
		180_000
	)

	it(
		"an `@example` written with no fence renders inside a `ts` block",
		() => {
			const section = sectionOf(page("causalog-store.md"), "DraftEventChain.InferDefined")
			expect(tsBlocks(section).filter((code) => code.includes("type MyDefined = DraftEventChain.InferDefined<typeof myChain>"))).not.toEqual(
				[]
			)
		},
		180_000
	)

	it(
		"a value's type breaks across lines, and a const function shows as a function",
		() => {
			const schema = tsBlocks(sectionOf(page("causalog-sync.md"), "SyncProtocol.SubmitBatchResponseSchema"))[0]!
			expect(schema.split("\n").length).toBeGreaterThan(5)
			const define = tsBlocks(sectionOf(page("causalog.md"), "Registry.define"))[0]!
			expect(define).toMatch(/^declare function define</)
		},
		180_000
	)
})
