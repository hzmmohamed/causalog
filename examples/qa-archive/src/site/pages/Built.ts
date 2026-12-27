/** `/built`: every stage and what it changed in the model, the built ones and the planned ones. */
import { Effect } from "effect"
import { STAGES } from "../../model.ts"
import { day, escape } from "../Html.ts"
import type { Page, SiteOptions } from "../Page.ts"

/** The stages still planned (the design's table): built stages come from `STAGES`. */
const PLANNED = [
	{ n: 2, name: "votes and scores", change: "Votes and scores; the accepted answer; tags revised into a list, read through a migration." },
	{ n: 3, name: "comments", change: "Comments under every post." },
	{ n: 4, name: "edits", change: "Edits and the revision history of a post." },
	{ n: 5, name: "closing", change: "Closing, reopening and duplicates." },
	{ n: 6, name: "bounties", change: "Bounties, opened and awarded." },
]

export const built = (options: SiteOptions) =>
	Effect.succeed({
		status: 200,
		title: "How this was built",
		on: "built",
		costs: [],
		body: `<h1 class="qt">How this was built</h1>
<p>The archive replays a site's public dump as events, in the order they happened, through the model's commands. It grows in stages, each one deployed over the store the stage before it filled, as a real team would grow a site. This deploy is at stage ${options.stage}.</p>
<ol class="stages">${[
			...STAGES.map((s) => `<li><b>Stage ${s.n}: ${escape(s.name)}</b>${s.n === options.stage ? ' <span class="badge tip">this deploy</span>' : ""}<br>${escape(s.change)} Imported up to ${day(s.cutoff)}.</li>`),
			...PLANNED.filter((p) => p.n > STAGES.length).map((p) => `<li><b>Stage ${p.n}: ${escape(p.name)}</b> <span class="badge">planned</span><br>${escape(p.change)}</li>`),
		].join("")}</ol>`,
	} satisfies Page)
