/** `/tags/:tag`, a tag's questions, and `/tags`, every tag with its count. */
import { Effect } from "effect"
import { tagsOf } from "../../stages/1-qa/queries.ts"
import { chip, timed } from "../Cost.ts"
import { escape } from "../Html.ts"
import { answerCounts, newest, questionList, questionRow, windowNote, type Page, type SiteOptions } from "../Page.ts"

/** How many questions a tag's page lists. */
export const TAG_QUESTIONS = 50

export const tag = (name: string, options: SiteOptions) =>
	Effect.gen(function* () {
		const [list, listed] = yield* timed("questions", "tag + payload", questionList(options))
		const shown = newest(list.questions, TAG_QUESTIONS, name)
		const [counts, counted] = yield* timed("answers", "fold", answerCounts(shown))
		const body = `<h1 class="qt">Questions tagged ${escape(name)}</h1>
<div class="meta"><span>The newest ${shown.length}</span>${chip(listed)}</div>
<p class="note">Stage 1 keeps a question's tags as the dump writes them, one string, and the stores can't search inside a string: the page reads every question and keeps this tag's. Stage 2 makes tags a list, which a query can ask for.</p>${windowNote(list.window, shown.length)}
<div class="qlist">${shown.map((q) => questionRow(q, counts[q.id] ?? 0, tagsOf(q.tagsRaw))).join("")}</div>
<div class="h2" style="font-size:13px;font-weight:500;color:var(--vp-c-text-2)">Answer counts${chip(counted)}</div>`
		return { status: 200, title: `Questions tagged ${name}`, on: "tags", body, costs: [listed, counted] } satisfies Page
	})

export const tags = (options: SiteOptions) =>
	Effect.gen(function* () {
		const [list, listed] = yield* timed("tags", "tag", questionList(options))
		const counts = new Map<string, number>()
		for (const q of list.questions) for (const t of tagsOf(q.tagsRaw)) counts.set(t, (counts.get(t) ?? 0) + 1)
		const sorted = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
		const body = `<h1 class="qt">Tags</h1>
<div class="meta"><span>${sorted.length} tags</span>${chip(listed)}</div>${windowNote(list.window, list.questions.length)}
<div class="qlist">${sorted.map(([t, n]) => `<div class="q two"><div class="n"><b>${n}</b>${n === 1 ? "question" : "questions"}</div><div><a href="/tags/${encodeURIComponent(t)}">${escape(t)}</a></div></div>`).join("")}</div>`
		return { status: 200, title: "Tags", on: "tags", body, costs: [listed] } satisfies Page
	})
