/** What a page gives the router, and what the pages share. */
import { Queries } from "causalog"
import { DateTime, Effect } from "effect"
import type { QuestionId, UserId } from "../kit.ts"
import { STAGES } from "../model.ts"
import { AnswerCounts, newest, NewestQuestions, UsersById, type QuestionSummary, type UserName } from "../stages/1-qa/queries.ts"
import type { Cost } from "./Cost.ts"
import { day, escape } from "./Html.ts"

/** What the router passes every page. */
export interface SiteOptions {
	readonly stage: number
	/** The source site's host, which every post links back to (`coffee.stackexchange.com`). */
	readonly site: string
	/** The queries to run instead of the stage's (a test's `NewestQuestions` with a small bound). */
	readonly queries?: { readonly NewestQuestions?: typeof NewestQuestions }
}

export interface Page {
	readonly status: number
	readonly title: string
	readonly on?: "questions" | "tags" | "built"
	readonly body: string
	readonly costs: ReadonlyArray<Cost>
}

/** How far back the question list narrows when every question is past its bound, widest first. */
const WINDOWS_DAYS = [365, 30, 7, 1] as const

/** The newest questions, every one or (past the query's bound) those of the widest window before the cutoff that fits. */
export const questionList = (options: SiteOptions) =>
	Effect.gen(function* () {
		const list = options.queries?.NewestQuestions ?? NewestQuestions
		const all = yield* Effect.result(Queries.run(list, {}))
		if (all._tag === "Success") return { questions: all.success.value, window: undefined as number | undefined }
		if (all.failure._tag !== "QueryBoundExceeded") return yield* Effect.fail(all.failure)
		const cutoff = DateTime.makeUnsafe(STAGES[Math.min(options.stage, STAGES.length) - 1]!.cutoff)
		for (const days of WINDOWS_DAYS) {
			const since = DateTime.subtract(cutoff, { days })
			const some = yield* Effect.result(Queries.run(list, { since }))
			if (some._tag === "Success") return { questions: some.success.value, window: days as number | undefined }
			if (some.failure._tag !== "QueryBoundExceeded") return yield* Effect.fail(some.failure)
		}
		return { questions: [] as ReadonlyArray<QuestionSummary>, window: 1 as number | undefined }
	})

/** The note a narrowed list shows. */
export const windowNote = (window: number | undefined, shown: number): string =>
	window === undefined
		? ""
		: `<p class="note">There are more questions than the list's query may read, so this is showing the newest ${shown}, from the last ${window} ${window === 1 ? "day" : "days"} before the stage's cutoff.</p>`

/** Answer counts of a list's questions. */
export const answerCounts = (questions: ReadonlyArray<QuestionSummary>) =>
	questions.length === 0
		? Effect.succeed({} as Record<string, number>)
		: Effect.map(Queries.run(AnswerCounts, { questions: questions.map((q) => q.id as QuestionId) }), (a) => a.value as Record<string, number>)

/** Names of these users, by their event id. */
export const namesOf = (users: ReadonlyArray<UserId>) =>
	users.length === 0
		? Effect.succeed(new Map<string, UserName>())
		: Effect.map(Queries.run(UsersById, { users: [...new Set(users)] }), (a) => new Map(a.value.map((u) => [u.id, u])))

/** A question in a list: answers, title and tags. */
export const questionRow = (q: QuestionSummary, answers: number, tags: ReadonlyArray<string>): string =>
	`<div class="q two"><div class="n"><b>${answers}</b>${answers === 1 ? "answer" : "answers"}</div><div><a href="/q/${q.seId}">${escape(q.title)}</a><div class="faint" style="font-size:12px">${tags
		.map((t) => `<a href="/tags/${encodeURIComponent(t)}" class="faint">${escape(t)}</a>`)
		.join(" · ")} · asked ${day(q.at)}</div></div></div>`

export { newest }
