/**
 * Stage 1's import commands. Each one takes its row's date as `at` and stamps the event with it, so the store
 * holds the site's history at the times it happened. (`Command.record` stamps the time it runs, so it isn't used.)
 */
import { Schema as S } from "effect"
import { Command, Id } from "../../kit.ts"

export const ImportUser = Command.make("ImportUser", {
	description: "Imports a user from the dump, dated by the row.",
	offline: true,
	input: { seId: S.Int, displayName: S.String, at: S.DateTimeUtc },
	emits: ["UserRegistered"],
	handle: (input, chain) =>
		chain.add("user", {
			tag: "UserRegistered",
			payload: { seId: input.seId, displayName: input.displayName },
			backlinks: {},
			occurredAt: input.at,
		}),
})

export const ImportQuestion = Command.make("ImportQuestion", {
	description: "Imports a question from the dump, dated by the row, with its first title, body and tags.",
	offline: true,
	input: {
		seId: S.Int,
		title: S.String,
		body: S.String,
		tagsRaw: S.String,
		owner: S.optional(Id.existing("UserRegistered")),
		at: S.DateTimeUtc,
	},
	emits: ["QuestionAsked"],
	handle: (input, chain) =>
		chain.add("question", {
			tag: "QuestionAsked",
			payload: { seId: input.seId, title: input.title, body: input.body, tagsRaw: input.tagsRaw },
			backlinks: input.owner === undefined ? {} : { owner: input.owner },
			occurredAt: input.at,
		}),
})

export const ImportAnswer = Command.make("ImportAnswer", {
	description: "Imports an answer from the dump, dated by the row, with its first body.",
	offline: true,
	input: {
		seId: S.Int,
		body: S.String,
		question: Id.existing("QuestionAsked"),
		owner: S.optional(Id.existing("UserRegistered")),
		at: S.DateTimeUtc,
	},
	emits: ["AnswerPosted"],
	handle: (input, chain) =>
		chain.add("answer", {
			tag: "AnswerPosted",
			payload: { seId: input.seId, body: input.body },
			backlinks: input.owner === undefined ? { question: input.question } : { question: input.question, owner: input.owner },
			occurredAt: input.at,
		}),
})

export const commands = [ImportUser, ImportQuestion, ImportAnswer] as const
