// The site for agents (DX-3): every page as Markdown at its URL with `.md` appended, `llms.txt` (an index of
// those pages, per the llms.txt proposal: an H1, a blockquote, H2 sections of links) and `llms-full.txt` (every
// page in the index's order). Written by `config.mts`'s `buildEnd` into the built site; nothing here is committed.
//
// A page's Markdown is its source with the frontmatter dropped and each `<<<` include replaced by the code it
// includes, so a page read as text holds the same code a reader of the HTML sees.
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { dirname, extname, join, relative, resolve, sep } from "node:path"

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

/** A page's source as plain Markdown: no frontmatter, its includes inlined as fenced code. */
export const pageMarkdown = (source: string, srcDir: string): string =>
	source
		.replace(/^---\n[\s\S]*?\n---\n+/, "")
		.replace(/^<<< @\/([^\s#{]+)(?:#([\w-]+))?.*$/gm, (_, path: string, name: string | undefined) => {
			const file = resolve(srcDir, path)
			const text = readFileSync(file, "utf8")
			const code = (name === undefined ? text : region(text, name)).replace(/^\s*\/\/ #(end)?region\b.*\n/gm, "")
			return `\`\`\`${fenceLanguage[extname(file)] ?? ""}\n${code.trimEnd()}\n\`\`\``
		})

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
 * Writes `<page>.md` for every page, `llms.txt` and `llms-full.txt` into `outDir`. `sections` lists the pages
 * `llms.txt` links, in order (the sidebar's); a page in no section is still written as Markdown.
 */
export const writeLlms = (options: {
	readonly srcDir: string
	readonly outDir: string
	readonly summary: string
	readonly sections: ReadonlyArray<LlmsSection>
}): void => {
	const { srcDir, outDir } = options
	const markdown = new Map<string, string>()
	const titles = new Map<string, string>()
	const descriptions = new Map<string, string>()
	for (const page of pagesOf(srcDir)) {
		const source = readFileSync(join(srcDir, page), "utf8")
		const text = pageMarkdown(source, srcDir)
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
				const summary = summaryOf(markdown.get(page)!)
				const name = summary.title === "" ? (titles.get(page) ?? page) : summary.title
				const description = descriptions.get(page) ?? summary.description
				return `- [${name}](${siteUrl}${page})${description === "" ? "" : `: ${description}`}`
			}),
			"",
		]),
	].join("\n")
	writeFileSync(join(outDir, "llms.txt"), index)
	const ordered = [...new Set(linked.flatMap(({ pages }) => pages))]
	writeFileSync(
		join(outDir, "llms-full.txt"),
		ordered.map((page) => `<!-- ${siteUrl}${page} -->\n\n${markdown.get(page)!.trim()}\n`).join("\n")
	)
	console.log(`llms: ${markdown.size} pages as Markdown, llms.txt (${ordered.length} linked) and llms-full.txt`)
}
