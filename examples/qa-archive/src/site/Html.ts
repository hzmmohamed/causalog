/** HTML helpers: every interpolated value goes through {@link escape}. */

const entities: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }

/** Text as HTML: the five characters that could open markup, escaped. */
export const escape = (s: string): string => s.replace(/[&<>"']/g, (c) => entities[c]!)

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

/** `2019-03-14T09:21:07.123Z` as `14 Mar 2019`. */
export const day = (iso: string): string => {
	const d = new Date(iso)
	return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`
}

const inline = (text: string): string =>
	escape(text)
		.replace(/`([^`\n]+)`/g, "<code>$1</code>")
		.replace(/\n/g, "<br>")

/**
 * A post's Markdown (the dump's revisions hold Markdown, not HTML), shown safely: paragraphs, code blocks (fenced or
 * indented by four spaces) and inline code. Everything else, links and emphasis included, stays as its text, escaped.
 */
export const markdown = (source: string): string => {
	const out: Array<string> = []
	const lines = source.replace(/\r\n?/g, "\n").split("\n")
	let paragraph: Array<string> = []
	const flush = () => {
		if (paragraph.length > 0) out.push(`<p>${inline(paragraph.join("\n"))}</p>`)
		paragraph = []
	}
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!
		if (/^\s*(```|~~~)/.test(line)) {
			flush()
			const fence = line.trim().slice(0, 3)
			const code: Array<string> = []
			for (i++; i < lines.length && !lines[i]!.trim().startsWith(fence); i++) code.push(lines[i]!)
			out.push(`<pre><code>${escape(code.join("\n"))}</code></pre>`)
		} else if (/^( {4}|\t)/.test(line) && paragraph.length === 0) {
			const code: Array<string> = []
			for (; i < lines.length && (/^( {4}|\t)/.test(lines[i]!) || (lines[i]!.trim() === "" && /^( {4}|\t)/.test(lines[i + 1] ?? ""))); i++)
				code.push(lines[i]!.replace(/^( {4}|\t)/, ""))
			i--
			out.push(`<pre><code>${escape(code.join("\n"))}</code></pre>`)
		} else if (line.trim() === "") flush()
		else paragraph.push(line)
	}
	flush()
	return out.join("\n")
}
