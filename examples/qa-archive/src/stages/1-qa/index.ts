/** Stage 1: users, questions and answers. */
import { commands } from "./commands.ts"
import { domains } from "./events.ts"
import { queries } from "./queries.ts"

export const stage = {
	n: 1,
	name: "questions and answers",
	/** The last date stage 1 imports, on the development site (coffee): three years of its history. */
	cutoff: "2017-12-31T23:59:59.999Z",
	domains,
	commands,
	queries,
} as const
