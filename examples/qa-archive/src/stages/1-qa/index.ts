/** Stage 1: users, questions and answers. */
import { commands } from "./commands.ts"
import { domains } from "./events.ts"
import { pages } from "./pages.ts"
import { queries } from "./queries.ts"

export const stage = {
	n: 1,
	name: "questions and answers",
	/** The last date stage 1 imports, on the development site (coffee): three years of its history. */
	cutoff: "2017-12-31T23:59:59.999Z",
	/** What it changed in the model, for "How this was built". */
	change: "Users, questions and answers, each dated by the dump; a question's tags as the dump stores them, one string like <a><b>.",
	/** The home page's note. */
	note: "This stage imported the site's users, questions and answers, each at the time it was posted, with the text it was first posted with.",
	domains,
	commands,
	queries,
	pages,
} as const
