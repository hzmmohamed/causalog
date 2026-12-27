/**
 * The timed cases: each stage-1 query kind, over parameters sampled from the store. The sample takes the 5
 * questions with the most answers, the 5 busiest tags and the 5 most active users, and 5 others of each at random,
 * seeded, so the same store gives the same sample.
 */
import { EventStore, Queries } from "causalog"
import { Effect, Stream } from "effect"
import { Filter, type QuestionId, type UserId } from "../src/kit.ts"
import { registryAt } from "../src/model.ts"
import { newest, NewestQuestions, QuestionThread, tagsOf, UserActivity } from "../src/stages/1-qa/queries.ts"
import { seeded } from "./stats.ts"

import type { Kind } from "../src/site/Cost.ts"

export type { Kind }

/** One timed case: a query kind over one parameter. */
export interface Case {
	/** What it reads, for the report (`question 4421 (12 answers)`). */
	readonly label: string
	readonly query: string
	readonly kind: Kind
	readonly params: Record<string, unknown>
	/** Runs it; succeeds with the events its answer shows. */
	readonly run: Effect.Effect<number, unknown, any>
}

/** What the cases are drawn from. */
export interface Sample {
	readonly questions: ReadonlyArray<{ readonly id: QuestionId; readonly seId: number; readonly answers: number }>
	readonly tags: ReadonlyArray<{ readonly tag: string; readonly questions: number }>
	readonly users: ReadonlyArray<{ readonly id: UserId; readonly seId: number; readonly posts: number }>
}

const SIDE = 5

/** The top `SIDE` by `weight`, and `SIDE` others drawn at random. */
const pick = <A>(all: ReadonlyArray<A>, weight: (a: A) => number, random: () => number): ReadonlyArray<A> => {
	const sorted = [...all].sort((a, b) => weight(b) - weight(a))
	const top = sorted.slice(0, SIDE)
	const rest = sorted.slice(SIDE)
	const drawn: Array<A> = []
	while (drawn.length < SIDE && rest.length > 0) drawn.push(rest.splice(Math.floor(random() * rest.length), 1)[0]!)
	return [...top, ...drawn]
}

/** The sample, read from the store at stage `n`. */
export const sampleOf = (n: number) =>
	Effect.gen(function* () {
		const registry = registryAt(n)
		const store = yield* EventStore.for(registry)
		const questions = new Map<string, { id: QuestionId; seId: number; answers: number }>()
		const tags = new Map<string, number>()
		const users = new Map<string, { posts: number }>()
		yield* Stream.runForEach(yield* store.query(Filter.tag("QuestionAsked")), (q) =>
			Effect.sync(() => {
				questions.set(q.id, { id: q.id as QuestionId, seId: q.payload.seId, answers: 0 })
				for (const tag of tagsOf(q.payload.tagsRaw)) tags.set(tag, (tags.get(tag) ?? 0) + 1)
				const owner = q.backlinks.owner as string | undefined
				if (owner !== undefined) users.set(owner, { posts: (users.get(owner)?.posts ?? 0) + 1 })
			})
		)
		yield* Stream.runForEach(yield* store.query(Filter.tag("AnswerPosted")), (a) =>
			Effect.sync(() => {
				const question = questions.get(a.backlinks.question as string)
				if (question !== undefined) question.answers++
				const owner = a.backlinks.owner as string | undefined
				if (owner !== undefined) users.set(owner, { posts: (users.get(owner)?.posts ?? 0) + 1 })
			})
		)
		const seIds = new Map<string, number>()
		yield* Stream.runForEach(yield* store.query(Filter.tag("UserRegistered")), (u) => Effect.sync(() => seIds.set(u.id, u.payload.seId)))
		const random = seeded(1)
		return {
			questions: pick([...questions.values()], (q) => q.answers, random),
			tags: pick([...tags].map(([tag, count]) => ({ tag, questions: count })), (t) => t.questions, random),
			users: pick([...users].map(([id, u]) => ({ id: id as UserId, seId: seIds.get(id) ?? 0, posts: u.posts })), (u) => u.posts, random),
		} satisfies Sample
	})

/** The queries the cases run, which a test may replace (a `NewestQuestions` with a small bound). */
export interface CaseQueries {
	readonly NewestQuestions?: typeof NewestQuestions
}

/** The timed cases at stage `n` over `sample`. */
export const cases = (n: number, sample: Sample, queries: CaseQueries = {}): ReadonlyArray<Case> => {
	void n
	const list = queries.NewestQuestions ?? NewestQuestions
	return [
		...sample.questions.map(
			(q): Case => ({
				label: `question ${q.seId} (${q.answers} answers)`,
				query: QuestionThread.name,
				kind: "lineage",
				params: { question: q.id },
				run: Effect.map(Queries.run(QuestionThread, { question: q.id }), (a) => a.value.length),
			})
		),
		{
			label: "the newest 30 questions",
			query: list.name,
			kind: "tag",
			params: {},
			run: Effect.map(Queries.run(list, {}), (a) => newest(a.value, 30).length),
		},
		...sample.tags.map(
			(t): Case => ({
				label: `tag ${t.tag} (${t.questions} questions)`,
				query: `${list.name} + <${t.tag}>`,
				kind: "tag + payload",
				params: { tag: t.tag },
				run: Effect.map(Queries.run(list, {}), (a) => newest(a.value, Number.MAX_SAFE_INTEGER, t.tag).length),
			})
		),
		...sample.users.map(
			(u): Case => ({
				label: `user ${u.seId} (${u.posts} posts)`,
				query: UserActivity.name,
				kind: "fold",
				params: { user: u.id },
				run: Effect.map(Queries.run(UserActivity, { user: u.id }), (a) => a.value.questions + a.value.answers),
			})
		),
	]
}
