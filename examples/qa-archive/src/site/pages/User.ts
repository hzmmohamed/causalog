/** `/users/:id`: a user's counts (a fold) and their posts (a lineage). */
import { Queries } from "causalog"
import { Effect } from "effect"
import type { QuestionId, UserId } from "../../kit.ts"
import { QuestionsById, UserActivity, UserBySeId, UserPosts } from "../../stages/1-qa/queries.ts"
import { chip, timed } from "../Cost.ts"
import { day, escape } from "../Html.ts"
import type { Page, SiteOptions } from "../Page.ts"

export const user = (seId: number, options: SiteOptions) =>
	Effect.gen(function* () {
		const [found, lookedUp] = yield* timed("lookup", "tag + payload", Queries.run(UserBySeId, { seId }))
		const who = found.value[0]
		if (who === undefined)
			return { status: 404, title: "Not found", body: `<h1 class="qt">No user ${seId}</h1><p>The archive holds no user with this id up to its stage's cutoff.</p>`, costs: [lookedUp] } satisfies Page
		const id = who.id as UserId
		const [activity, folded] = yield* timed("activity", "fold", Queries.run(UserActivity, { user: id }))
		const [posts, listed] = yield* timed("posts", "lineage", Queries.run(UserPosts, { user: id }))
		const answered = [...new Set(posts.value.flatMap((p) => (p.question === undefined ? [] : [p.question as QuestionId])))]
		const [questions, titled] = yield* timed(
			"titles",
			"tag",
			answered.length === 0 ? Effect.succeed([]) : Effect.map(Queries.run(QuestionsById, { questions: answered }), (a) => a.value)
		)
		const byId = new Map(questions.map((q) => [q.id, q]))
		const items = [...posts.value].reverse().map((p) => {
			if (p.kind === "question") return `<div class="q two"><div class="n"><b>Q</b>${day(p.at)}</div><div><a href="/q/${p.seId}">${escape(p.title ?? "")}</a></div></div>`
			const q = p.question === undefined ? undefined : byId.get(p.question)
			return `<div class="q two"><div class="n"><b>A</b>${day(p.at)}</div><div>an answer to ${q === undefined ? "a question" : `<a href="/q/${q.seId}">${escape(q.title)}</a>`} · <a href="https://${escape(options.site)}/a/${p.seId}">original</a></div></div>`
		})
		const { questions: asked, answers } = activity.value
		const body = `<h1 class="qt">${escape(who.displayName)}</h1>
<div class="meta"><span>${asked} ${asked === 1 ? "question" : "questions"} · ${answers} ${answers === 1 ? "answer" : "answers"}</span><span><a href="https://${escape(options.site)}/users/${who.seId}">profile on the source site</a></span>${chip(folded)}</div>
<div class="h2">Posts${chip(listed)}</div>
<div class="qlist">${items.join("")}</div>`
		return { status: 200, title: who.displayName, body, costs: [lookedUp, folded, listed, titled] } satisfies Page
	})
