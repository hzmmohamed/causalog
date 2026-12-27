/** `/`: the stage's note and the newest 30 questions. */
import { Effect } from "effect"
import { STAGES } from "../../model.ts"
import { tagsOf } from "../../stages/1-qa/queries.ts"
import { chip, timed } from "../Cost.ts"
import { day, escape } from "../Html.ts"
import { answerCounts, newest, questionList, questionRow, windowNote, type Page, type SiteOptions } from "../Page.ts"

/** How many questions the home page lists. */
export const HOME_QUESTIONS = 30

export const home = (options: SiteOptions) =>
	Effect.gen(function* () {
		const stage = STAGES[Math.min(options.stage, STAGES.length) - 1]!
		const [list, listed] = yield* timed("newest", "tag", questionList(options))
		const shown = newest(list.questions, HOME_QUESTIONS)
		const [counts, counted] = yield* timed("answers", "fold", answerCounts(shown))
		const body = `<div class="block tip" style="margin-bottom:16px"><div class="block-title">Stage ${stage.n}: ${escape(stage.name)}</div>
${escape(stage.note)} It holds the site's history up to its cutoff, ${day(stage.cutoff)}. <a href="/built">What changed in the model →</a></div>
<div class="h2">Newest questions${chip(listed)}</div>${windowNote(list.window, shown.length)}
<div class="qlist">${shown.map((q) => questionRow(q, counts[q.id] ?? 0, tagsOf(q.tagsRaw))).join("")}</div>
<div class="h2" style="font-size:13px;font-weight:500;color:var(--vp-c-text-2)">Answer counts${chip(counted)}</div>`
		return { status: 200, title: "Newest questions", on: "questions", body, costs: [listed, counted] } satisfies Page
	})
