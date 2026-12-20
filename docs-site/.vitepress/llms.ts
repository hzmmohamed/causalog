// The site for agents (DX-3): every page as Markdown at its URL with `.md` appended, `llms.txt` (an index of
// those pages, per the llms.txt proposal: an H1, a blockquote, H2 sections of links) and `llms-full.txt` (every
// page in the index's order). Written by `config.mts`'s `buildEnd` into the built site; nothing here is committed.
//
// A page's Markdown is its source with the frontmatter dropped and each `<<<` include replaced by the code it
// includes, so a page read as text holds the same code a reader of the HTML sees.
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { dirname, extname, join, posix as posixPath, relative, resolve, sep } from "node:path"

/** Where the site is published (`config.mts`'s `base` under the GitHub Pages host). */
export const siteUrl = "https://hzmmohamed.github.io/causalog/"

/** A section of `llms.txt`: its heading and the site paths of its pages (`guide/install`, `guide/`). */
export interface LlmsSection {
	readonly title: string
	readonly links: ReadonlyArray<string>
}

const posix = (path: string) => path.split(sep).join("/")

const fenceLanguage: Record<string, string> = { ".ts": "ts", ".mts": "ts", ".tsx": "tsx", ".js": "js", ".json": "json", ".sql": "sql" }

/** The lines between `#region name` and `#endregion name`, dedented, as VitePress includes them. */
const region = (text: string, name: string): string => {
	const lines = text.split("\n")
	const start = lines.findIndex((line) => new RegExp(`#region ${name}\\b`).test(line))
	const end = lines.findIndex((line, i) => i > start && new RegExp(`#endregion ${name}\\b`).test(line))
	if (start === -1 || end === -1) throw new Error(`llms: no region "${name}"`)
	const body = lines.slice(start + 1, end)
	const indent = Math.min(...body.filter((line) => line.trim() !== "").map((line) => /^\s*/.exec(line)![0].length))
	return body.map((line) => line.slice(Number.isFinite(indent) ? indent : 0)).join("\n")
}

/**
 * `text` with `f` applied to each line outside fenced blocks (a fence is closed by one of its character at least
 * as long), and `code` to each fenced block's lines, as they are.
 */
const byFence = (text: string, f: (line: string) => string): string => {
	let open: string | undefined
	return text
		.split("\n")
		.map((line) => {
			const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
			if (open === undefined) {
				if (m !== null) {
					open = m[1]
					return line
				}
				return f(line)
			}
			if (m !== null && m[1][0] === open[0] && m[1].length >= open.length && m[2].trim() === "") open = undefined
			return line
		})
		.join("\n")
}

/** An include line (`<<< @/path#region`), outside a fenced block. */
const includeLine = /^<<< @\/([^\s#{]+)(?:#([\w-]+))?.*$/

/** A page's source as plain Markdown: no frontmatter, its includes inlined as fenced code. */
export const pageMarkdown = (source: string, srcDir: string): string =>
	byFence(source.replace(/^---\n[\s\S]*?\n---\n+/, ""), (line) => {
		const m = includeLine.exec(line)
		if (m === null) return line
		const file = resolve(srcDir, m[1]!)
		const text = readFileSync(file, "utf8")
		const code = (m[2] === undefined ? text : region(text, m[2])).replace(/^\s*\/\/ #(end)?region\b.*\n/gm, "")
		return `\`\`\`${fenceLanguage[extname(file)] ?? ""}\n${code.trimEnd()}\n\`\`\``
	})

/** Why a page's Markdown is not plain: an include left outside a fence, or a region marker in inlined code. */
export const leftoverOf = (markdown: string): string | undefined => {
	let found: string | undefined
	byFence(markdown, (line) => {
		if (found === undefined && line.startsWith("<<< ")) found = `an include left: ${line}`
		return line
	})
	const marker = /^\s*\/\/ #(end)?region\b.*$/m.exec(markdown)
	return found ?? (marker === null ? undefined : `a region marker left: ${marker[0].trim()}`)
}

/** The site path of a page (`guide/install.md` is `guide/install`, `guide/index.md` is `guide/`). */
const pathOf = (page: string): string => page.replace(/(^|\/)index\.md$/, "$1").replace(/\.md$/, "")

const repoBlob = "https://github.com/hzmmohamed/causalog/blob/main/"

/**
 * `markdown` (the page `page`) with every relative link made absolute, outside fenced blocks and inline code:
 * `./serve` from `guide/cli.md` is `<site>guide/serve`, `/sync` is `<site>sync`, `#a` is the page's own URL with
 * the anchor, and a path out of the site (`../../docs/…`) is the file on GitHub. For `llms.txt` and
 * `llms-full.txt`, which are read away from the page's folder.
 */
export const absoluteLinks = (markdown: string, page: string): string =>
	byFence(markdown, (line) =>
		line
			.split(/(`[^`]*`)/)
			.map((part, i) =>
				i % 2 === 1
					? part
					: part.replace(/\]\(([^)\s]+)\)/g, (whole, target: string) => {
							if (/^[a-z][a-z0-9+.-]*:/i.test(target)) return whole
							if (target.startsWith("#")) return `](${siteUrl}${pathOf(page)}${target})`
							if (target.startsWith("/")) return `](${siteUrl}${target.slice(1)})`
							const resolved = posixPath.normalize(posixPath.join(posixPath.dirname(page), target))
							return resolved.startsWith("../")
								? `](${repoBlob}${posixPath.normalize(posixPath.join("docs-site", resolved))})`
								: `](${siteUrl}${resolved})`
						})
			)
			.join("")
	)

/** A link left relative in `text` (outside fences and inline code), if any. */
export const relativeLinkOf = (text: string): string | undefined => {
	let found: string | undefined
	byFence(text, (line) => {
		for (const part of line.split(/(`[^`]*`)/).filter((_, i) => i % 2 === 0))
			for (const m of part.matchAll(/\]\(([^)\s]+)\)/g))
				if (found === undefined && !/^[a-z][a-z0-9+.-]*:/i.test(m[1]!)) found = m[0]
		return line
	})
	return found
}

/** Every page of the site, by its source path relative to `srcDir` (`guide/install.md`). */
const pagesOf = (srcDir: string, dir = srcDir): Array<string> =>
	readdirSync(dir).flatMap((name) => {
		const full = join(dir, name)
		if (name.startsWith(".") || name === "node_modules") return []
		if (statSync(full).isDirectory()) return pagesOf(srcDir, full)
		return name.endsWith(".md") ? [posix(relative(srcDir, full))] : []
	})

/** A page's source path from a link's site path: `guide/` is `guide/index.md`, `guide/install` is `guide/install.md`. */
const sourceOf = (link: string): string => (link === "" || link.endsWith("/") ? `${link}index.md` : `${link}.md`)

/** The page's title (its first heading) and the first sentence of its first paragraph. */
const summaryOf = (markdown: string): { readonly title: string; readonly description: string } => {
	const title = /^#\s+(.+)$/m.exec(markdown)?.[1]?.trim() ?? ""
	const paragraph =
		markdown
			.split(/\n\s*\n/)
			.map((block) => block.trim())
			.find((block) => block !== "" && !/^(#|<<<|```|\||>|-|\*|:::|<)/.test(block)) ?? ""
	const sentence = /^[\s\S]*?[.:](\s|$)/.exec(paragraph.replace(/\s+/g, " "))?.[0] ?? paragraph
	return { title: title.replace(/`/g, ""), description: sentence.trim().replace(/[.:]$/, "") }
}

/**
 * The checks above on a planted page, so a matcher that matches nothing cannot pass: run by {@link writeLlms}
 * before it writes anything. Throws on the first difference.
 */
export const selfCheck = (): void => {
	const planted = [
		"[a](./serve) [b](/sync#x) [c](#y) [d](../first-principles) [e](https://e.org) [f](../../docs/a.md) `[g](./g)`",
		"```md",
		"[h](./h)",
		"<<< @/../planted.ts",
		"```",
	].join("\n")
	const expected = [
		`[a](${siteUrl}guide/serve) [b](${siteUrl}sync#x) [c](${siteUrl}guide/cli#y) [d](${siteUrl}first-principles) [e](https://e.org) [f](${repoBlob}docs/a.md) \`[g](./g)\``,
		"```md",
		"[h](./h)",
		"<<< @/../planted.ts",
		"```",
	].join("\n")
	const absolute = absoluteLinks(planted, "guide/cli.md")
	if (absolute !== expected) throw new Error(`llms: absoluteLinks gave\n${absolute}\nnot\n${expected}`)
	if (relativeLinkOf(absolute) !== undefined) throw new Error("llms: relativeLinkOf reports a link in code")
	if (relativeLinkOf(planted) !== "](./serve)") throw new Error("llms: relativeLinkOf misses a relative link")
	if (leftoverOf(planted) !== undefined) throw new Error("llms: leftoverOf reports an include inside a fence")
	if (leftoverOf("text\n<<< @/../planted.ts") === undefined) throw new Error("llms: leftoverOf misses an include")
	if (leftoverOf("```ts\n// #region a\n```") === undefined) throw new Error("llms: leftoverOf misses a region marker")
}

/**
 * Writes `<page>.md` for every page, `llms.txt` and `llms-full.txt` into `outDir`. `sections` lists the pages
 * `llms.txt` links, in order (the sidebar's); a page in no section is still written as Markdown.
 */
export const writeLlms = (options: {
	readonly srcDir: string
	readonly outDir: string
	readonly summary: string
	readonly sections: ReadonlyArray<LlmsSection>
}): void => {
	selfCheck()
	const { srcDir, outDir } = options
	const markdown = new Map<string, string>()
	const titles = new Map<string, string>()
	const descriptions = new Map<string, string>()
	for (const page of pagesOf(srcDir)) {
		const source = readFileSync(join(srcDir, page), "utf8")
		const text = pageMarkdown(source, srcDir)
		const leftover = leftoverOf(text)
		if (leftover !== undefined) throw new Error(`llms: ${page} is not plain Markdown: ${leftover}`)
		markdown.set(page, text)
		// A page without a heading (the demo) is named by its frontmatter's title; a frontmatter description wins.
		const front = /^---\n([\s\S]*?)\n---\n/.exec(source)?.[1] ?? ""
		const title = /^title:\s*"?(.+?)"?\s*$/m.exec(front)?.[1]
		if (title !== undefined) titles.set(page, title)
		const description = /^description:\s*"?(.+?)"?\s*$/m.exec(front)?.[1]
		if (description !== undefined) descriptions.set(page, description.replace(/\.$/, ""))
		const out = join(outDir, page)
		mkdirSync(dirname(out), { recursive: true })
		writeFileSync(out, text)
	}
	const linked = options.sections.map((section) => ({
		title: section.title,
		pages: section.links.map(sourceOf).filter((page) => {
			if (!markdown.has(page)) throw new Error(`llms: ${page} is linked from the sidebar and is not a page`)
			return true
		}),
	}))
	const index = [
		"# causalog",
		"",
		`> ${options.summary}`,
		"",
		"Every page below is Markdown; the same page as HTML is its URL without `.md`.",
		"",
		...linked.flatMap(({ title, pages }) => [
			`## ${title}`,
			"",
			...pages.map((page) => {
				const summary = summaryOf(absoluteLinks(markdown.get(page)!, page))
				const name = summary.title === "" ? (titles.get(page) ?? page) : summary.title
				const description = descriptions.get(page) ?? summary.description
				return `- [${name}](${siteUrl}${page})${description === "" ? "" : `: ${description}`}`
			}),
			"",
		]),
	].join("\n")
	const ordered = [...new Set(linked.flatMap(({ pages }) => pages))]
	const full = ordered.map((page) => `<!-- ${siteUrl}${page} -->\n\n${absoluteLinks(markdown.get(page)!, page).trim()}\n`).join("\n")
	for (const [file, text] of [["llms.txt", index], ["llms-full.txt", full]] as const) {
		const left = relativeLinkOf(text)
		if (left !== undefined) throw new Error(`llms: ${file} holds a relative link, ${left}`)
		writeFileSync(join(outDir, file), text)
	}
	console.log(`llms: ${markdown.size} pages as Markdown, llms.txt (${ordered.length} linked) and llms-full.txt`)
}
