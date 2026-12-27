/**
 * Stage 1's queries, one per kind the benchmark times:
 *
 * - `QuestionThread`, lineage: a question and the answers that trace to it.
 * - `NewestQuestions`, tag: every question's summary (or those since a date). A fold is built without the
 *   parameters, so the page takes the newest it shows; the tag page tests `<tag>` in `tagsRaw` in process too,
 *   since the SQL stores can't test a substring of a string. Stage 2 makes tags a list, and a tag's feed a query.
 * - `UserActivity`, a fold: how many questions and answers a user posted.
 *
 * And the ones the pages read besides: a post or user by its dump id (`QuestionBySeId`, `UserBySeId`: an equality on
 * the payload, which every store answers itself), authors' names (`UsersById`), questions by id (`QuestionsById`),
 * answer counts (`AnswerCounts`) and a user's posts (`UserPosts`).
 */
import { DateTime, Option, Schema as S } from "effect"
import { Filter, Query, QuestionId, UserId } from "../../kit.ts"

/** One post of a thread, the question first. */
export interface ThreadPost {
	readonly id: string
	readonly kind: "question" | "answer"
	readonly seId: number
	readonly title?: string
	readonly tagsRaw?: string
	readonly body: string
	readonly owner?: UserId
	readonly at: string
}

export const QuestionThread = Query.make("QuestionThread", {
	description: "A question and its answers, in the order they were posted.",
	params: { question: QuestionId },
	sources: ({ question }) =>
		Filter.or(Filter.tag("QuestionAsked").only(question), Filter.tag("AnswerPosted").tracesTo(question, { via: "question" })),
	fold: (f) =>
		f.list(
			(event): ThreadPost => {
				const owner = Option.getOrUndefined(Option.fromNullishOr(event.backlinks.owner as UserId | undefined))
				const base = { id: event.id, seId: event.payload.seId, body: event.payload.body, at: DateTime.formatIso(event.occurredAt), ...(owner === undefined ? {} : { owner }) }
				return event.tag === "QuestionAsked"
					? { ...base, kind: "question", title: event.payload.title, tagsRaw: event.payload.tagsRaw }
					: { ...base, kind: "answer" }
			}
		),
	bound: { events: 10_000 },
})

/** A question as a list shows it. */
export interface QuestionSummary {
	readonly id: string
	readonly seId: number
	readonly title: string
	readonly tagsRaw: string
	readonly at: string
}

/** The most questions `NewestQuestions` folds; past it the page narrows to a window (`since`). */
export const newestBound = 50_000

/** `NewestQuestions` with another bound: the tests make one past its bound with a small one. */
export const makeNewestQuestions = (events: number) =>
	Query.make("NewestQuestions", {
		description: "Every question's summary, oldest first, or only those asked since a date.",
		params: { since: S.optional(S.DateTimeUtc) },
		sources: ({ since }) => Filter.tag("QuestionAsked", since === undefined ? {} : { occurredAt: { from: since } }),
		fold: (f) =>
			f.list(
				(event): QuestionSummary => ({
					id: event.id,
					seId: event.payload.seId,
					title: event.payload.title,
					tagsRaw: event.payload.tagsRaw,
					at: DateTime.formatIso(event.occurredAt),
				})
			),
		bound: { events },
	})

export const NewestQuestions = makeNewestQuestions(newestBound)

/** The tags of a question, from the dump's `<a><b>` string. */
export const tagsOf = (tagsRaw: string): ReadonlyArray<string> =>
	tagsRaw.startsWith("|") ? tagsRaw.split("|").filter((t) => t !== "") : [...tagsRaw.matchAll(/<([^>]+)>/g)].map((m) => m[1]!)

/** The newest `limit` of a list answer, newest first, of one tag when `tag` is given. */
export const newest = (questions: ReadonlyArray<QuestionSummary>, limit: number, tag?: string): ReadonlyArray<QuestionSummary> => {
	const out: Array<QuestionSummary> = []
	for (let i = questions.length - 1; i >= 0 && out.length < limit; i--) {
		const q = questions[i]!
		if (tag === undefined || q.tagsRaw.includes(`<${tag}>`)) out.push(q)
	}
	return out
}

export const UserActivity = Query.make("UserActivity", {
	description: "How many questions and answers a user posted.",
	params: { user: UserId },
	sources: { template: ({ user }) => Filter.tag(["QuestionAsked", "AnswerPosted"]).tracesTo(user, { via: "owner" }) },
	fold: (f) => f.all({ questions: f.count("QuestionAsked"), answers: f.count("AnswerPosted") }),
	bound: { events: 100_000 },
})

/** A user as a page names them. */
export interface UserName {
	readonly id: string
	readonly seId: number
	readonly displayName: string
}

export const UsersById = Query.make("UsersById", {
	description: "Users by their ids: what a page shows as each author's name.",
	params: { users: S.Array(UserId) },
	sources: ({ users }) => Filter.tag("UserRegistered").only(...users),
	fold: (f) => f.list((event): UserName => ({ id: event.id, seId: event.payload.seId, displayName: event.payload.displayName })),
	bound: { events: 1_000 },
})

/** A post of a user's, as their page lists it. */
export interface UserPost {
	readonly id: string
	readonly kind: "question" | "answer"
	readonly seId: number
	readonly title?: string
	readonly question?: string
	readonly at: string
}

export const UserPosts = Query.make("UserPosts", {
	description: "A user's questions and answers, oldest first.",
	params: { user: UserId },
	sources: { template: ({ user }) => Filter.tag(["QuestionAsked", "AnswerPosted"]).tracesTo(user, { via: "owner" }) },
	fold: (f) =>
		f.list(
			(event): UserPost =>
				event.tag === "QuestionAsked"
					? { id: event.id, kind: "question", seId: event.payload.seId, title: event.payload.title, at: DateTime.formatIso(event.occurredAt) }
					: { id: event.id, kind: "answer", seId: event.payload.seId, question: event.backlinks.question as string, at: DateTime.formatIso(event.occurredAt) }
		),
	bound: { events: 100_000 },
})

/** A question by its dump id: what `/q/:id` reads first. */
export const QuestionBySeId = Query.make("QuestionBySeId", {
	description: "The question with this dump id, if it was imported.",
	params: { seId: S.Int },
	sources: ({ seId }) => Filter.tag("QuestionAsked").where({ seId }),
	fold: (f) => f.list((event) => ({ id: event.id as QuestionId })),
	bound: { events: 10 },
})

/** A user by their dump id: what `/users/:id` reads first. */
export const UserBySeId = Query.make("UserBySeId", {
	description: "The user with this dump id, if they were imported.",
	params: { seId: S.Int },
	sources: ({ seId }) => Filter.tag("UserRegistered").where({ seId }),
	fold: (f) => f.list((event): UserName => ({ id: event.id, seId: event.payload.seId, displayName: event.payload.displayName })),
	bound: { events: 10 },
})

/** Questions by their ids, as a list shows them. */
export const QuestionsById = Query.make("QuestionsById", {
	description: "Questions by their ids, as a list shows them.",
	params: { questions: S.Array(QuestionId) },
	sources: ({ questions }) => Filter.tag("QuestionAsked").only(...questions),
	fold: (f) =>
		f.list(
			(event): QuestionSummary => ({ id: event.id, seId: event.payload.seId, title: event.payload.title, tagsRaw: event.payload.tagsRaw, at: DateTime.formatIso(event.occurredAt) })
		),
	bound: { events: 1_000 },
})

/** How many answers each of these questions has, by the question's id (a question with none is absent). */
export const AnswerCounts = Query.make("AnswerCounts", {
	description: "How many answers each of these questions has.",
	params: { questions: S.Array(QuestionId) },
	sources: ({ questions }) => Filter.tag("AnswerPosted").tracesToAny(questions, { via: "question" }),
	fold: (f) => f.groupBy("QuestionAsked", { AnswerPosted: "question" }, f.count()),
	bound: { events: 100_000 },
})

export const queries = [
	QuestionThread,
	NewestQuestions,
	UserActivity,
	UsersById,
	UserPosts,
	QuestionBySeId,
	UserBySeId,
	QuestionsById,
	AnswerCounts,
] as const
