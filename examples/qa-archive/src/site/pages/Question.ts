/** `/q/:id`: a question and its answers, in one column (1A), each section's query cost at its heading (2B). */
import { Queries } from "causalog"
import { Effect } from "effect"
import type { UserId } from "../../kit.ts"
import { QuestionBySeId, QuestionThread, tagsOf, type ThreadPost, type UserName } from "../../stages/1-qa/queries.ts"
import { chip, timed } from "../Cost.ts"
import { day, escape, markdown } from "../Html.ts"
import { namesOf, type Page, type SiteOptions } from "../Page.ts"

/** The author, linked to their profile on the source site, or "a deleted user". */
export const author = (owner: UserId | undefined, names: ReadonlyMap<string, UserName>, site: string): string => {
	const user = owner === undefined ? undefined : names.get(owner)
	if (user === undefined) return `<span class="faint">a deleted user</span>`
	return `<b><a href="https://${escape(site)}/users/${user.seId}">${escape(user.displayName)}</a></b> · <a href="/users/${user.seId}">posts here</a>`
}

const post = (p: ThreadPost, names: ReadonlyMap<string, UserName>, options: SiteOptions, answers: number): string => {
	const original = `https://${escape(options.site)}/${p.kind === "question" ? "q" : "a"}/${p.seId}`
	const tags =
		p.kind === "question"
			? `<div class="tags">${tagsOf(p.tagsRaw ?? "").map((t) => `<a class="badge" href="/tags/${encodeURIComponent(t)}">${escape(t)}</a>`).join("")}</div>`
			: ""
	const score = p.kind === "question" ? `<div class="score">${answers}<small>${answers === 1 ? "answer" : "answers"}</small></div>` : `<div class="score"></div>`
	return `<div class="post">${score}<div class="body">
${markdown(p.body)}
${tags}<div class="by">${p.kind === "question" ? "asked" : "answered"} ${day(p.at)} by ${author(p.owner, names, options.site)} · <a href="${original}">original</a></div>
</div></div>`
}

export const question = (seId: number, options: SiteOptions) =>
	Effect.gen(function* () {
		const [found, lookedUp] = yield* timed("lookup", "tag + payload", Queries.run(QuestionBySeId, { seId }))
		const id = found.value[0]?.id
		if (id === undefined)
			return { status: 404, title: "Not found", body: `<h1 class="qt">No question ${seId}</h1><p>The archive holds no question with this id up to its stage's cutoff.</p>`, costs: [lookedUp] } satisfies Page
		const [thread, threaded] = yield* timed("question", "lineage", Queries.run(QuestionThread, { question: id }))
		const posts = thread.value
		const asked = posts[0]!
		const answers = posts.slice(1)
		const owners = posts.flatMap((p) => (p.owner === undefined ? [] : [p.owner]))
		const [names, named] = yield* timed("authors", "tag", namesOf(owners))
		const heading = `${answers.length} ${answers.length === 1 ? "answer" : "answers"}`
		const body = `<h1 class="qt">${escape(asked.title ?? "")}</h1>
<div class="meta"><span>Asked ${day(asked.at)}</span><span>${heading}</span><span><a href="https://${escape(options.site)}/q/${asked.seId}">original</a></span>${chip(threaded)}</div>
${post(asked, names, options, answers.length)}
<div class="h2">${heading}${chip(threaded, { same: true })}</div>
${answers.map((a) => post(a, names, options, 0)).join("\n")}`
		return { status: 200, title: asked.title ?? "Question", on: "questions", body, costs: [lookedUp, threaded, named] } satisfies Page
	})
