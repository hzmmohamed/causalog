/** The page around every page's body: the bar with the stage badge, the body, the cost total, the credit line. */
import { PLANNED_STAGES, STAGES } from "../model.ts"
import { total, type Cost } from "./Cost.ts"
import { escape } from "./Html.ts"
import { STYLE } from "./style.ts"

export interface LayoutOptions {
	readonly title: string
	readonly stage: number
	/** The source site's host (`coffee.stackexchange.com`). */
	readonly site: string
	/** Which nav link is on. */
	readonly on?: "questions" | "tags" | "built"
	/** The body, already HTML. */
	readonly body: string
	readonly costs: ReadonlyArray<Cost>
}

/** The source site's short name, as the credit line says it: `coffee` for `coffee.stackexchange.com`. */
export const siteName = (host: string): string => host.replace(/\.stackexchange\.com$/, "").replace(/\.com$/, "")

/** The stage badge: `Stage 1 of 6 · questions and answers`. */
export const badge = (stage: number): string => `Stage ${stage} of ${PLANNED_STAGES} · ${STAGES[stage - 1]?.name ?? ""}`

export const layout = (options: LayoutOptions): string => {
	const link = (href: string, label: string, key: LayoutOptions["on"]) =>
		`<a href="${href}"${options.on === key ? ' class="on"' : ""}>${label}</a>`
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(options.title)} · Q&amp;A archive</title>
<style>${STYLE}</style>
</head>
<body><div class="app"><div class="page">
<div class="nav"><a class="nav-title" href="/">Q&amp;A archive</a><span class="badge tip" style="margin-left:8px">${escape(badge(options.stage))}</span>
<div class="nav-links">${link("/", "Questions", "questions")}${link("/tags", "Tags", "tags")}${link("/built", "How this was built", "built")}</div></div>
<div class="wrap">${options.body}</div>
${total(options.costs)}
<div class="credit">From the ${escape(siteName(options.site))} site of the Stack Exchange network, under CC BY-SA 4.0. Each post links its original and its author.</div>
</div></div></body>
</html>
`
}
