/**
 * Stage 1's events: users, questions and answers, as the dump has them. Tags are one string, `<a><b>`, as the dump
 * stores them; stage 2 revises them into a list. Each event names its dump row's `Id` (`seId`) as its fact key, so
 * an import run twice, or resumed, appends each row once.
 */
import { Registry } from "causalog"
import { Schema as S } from "effect"

/** Stage 1's registry fragment, spread into `Registry.define` with the later stages' (`model.ts`). */
export const domains = {
	Community: {
		UserRegistered: {
			payload: { seId: S.Int, displayName: S.String },
			oneFactPer: ["seId"],
			description: "a user's registration on the site",
		},
	},
	Asking: {
		QuestionAsked: {
			payload: { seId: S.Int, title: S.String, body: S.String, tagsRaw: S.String },
			// A deleted user, or the site's Community user, owns no event: the question has no owner then.
			backlinks: { owner: Registry.optional("UserRegistered") },
			oneFactPer: ["seId"],
			description: "a question asked",
		},
		AnswerPosted: {
			payload: { seId: S.Int, body: S.String },
			backlinks: { question: "QuestionAsked", owner: Registry.optional("UserRegistered") },
			oneFactPer: ["seId"],
			description: "an answer to a question",
		},
	},
} as const
