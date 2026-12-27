/** Stage 1: users, questions and answers. */
import { commands } from "./commands.ts"
import { domains } from "./events.ts"
import { queries } from "./queries.ts"

export const stage = {
	n: 1,
	name: "questions and answers",
	domains,
	commands,
	queries,
} as const
