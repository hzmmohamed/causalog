// What the roadmap page (`docs-site/roadmap.md`) shows for each area: the question a user asks of it, and one line
// per ability. A line is done when every issue it names is closed; one with an issue that an open pull request
// closes is being built. Abilities that shipped before the issues existed say `done: true` and name no issue.
// `polish: true` marks a line that tidies what exists rather than adding to it.
//
// Lines are written by hand. A new one is drafted with the criteria of the issue that adds it
// (docs/factory/criteria.md, "Drafting a block") and approved with that batch.

export interface AbilityLine {
	readonly text: string
	readonly issues: ReadonlyArray<number>
	readonly done?: true
	readonly polish?: true
}

export interface Area {
	/** The suffix of the area's `area:*` label. */
	readonly key: string
	readonly title: string
	readonly question: string
	readonly lines: ReadonlyArray<AbilityLine>
}

/** Shown at the top of the page while any of its issues is open: something that waits on the owner. */
export const waiting = {
	title: "Not on npm yet.",
	text: "Publishing waits on two steps only the owner can take: the npm organisation and trusted publishing.",
	issues: [347, 348],
} as const

export const areas: ReadonlyArray<Area> = [
	{
		key: "model",
		title: "Model and commands",
		question: "Can I define events, commands and rules?",
		lines: [
			{ text: "Events, commands and rules in one model", issues: [], done: true },
			{ text: "Typed ids, named through the kit", issues: [], done: true },
			{ text: "Verify checks the rules, within budgets you name", issues: [323] },
			{
				text: "One name and one way for each thing",
				polish: true,
				issues: [359, 360, 361, 363, 366, 367, 369, 370, 371, 372, 373, 414, 436, 495, 496, 497, 499, 501, 505, 523, 532, 536],
			},
			{ text: "A model that grows feature by feature", issues: [550] },
			{ text: "Old history imported at its real dates", issues: [551] },
		],
	},
	{
		key: "stores",
		title: "Stores",
		question: "Where can the data live?",
		lines: [
			{ text: "Postgres, SQLite, key-value and in-memory", issues: [], done: true },
			{ text: "Export any store and restore it", issues: [229] },
			{ text: "Store options given as layers", polish: true, issues: [435, 504, 537] },
			{ text: "A store on a Cloudflare Durable Object", issues: [213, 214, 215, 217, 223] },
			{ text: "Archives and backfill to object storage", issues: [235] },
		],
	},
	{
		key: "sync",
		title: "Sync and phones",
		question: "Can a phone work offline and sync later?",
		lines: [
			{ text: "Devices sync through a hub, offline first", issues: [], done: true },
			{ text: "A device set up in one call", polish: true, issues: [368, 432, 433, 494, 533, 535] },
			{ text: "A device follows the hub's rewrites", issues: [482] },
			{ text: "The hub on a Durable Object", issues: [222], done: true },
			{ text: "Pair a device with its own key", issues: [252, 253] },
		],
	},
	{
		key: "projections",
		title: "Projections and queries",
		question: "Can I keep read tables and fast queries?",
		lines: [
			{ text: "Projectors report what failed and why", issues: [198, 200] },
			{ text: "Queries stop at their bound; a SQL accelerator", issues: [202, 461] },
			{ text: "A projection package for each store", issues: [201, 511] },
			{ text: "Queries kept warm, with freshness per query", issues: [203, 204, 512] },
			{ text: "Read tables in SQLite on a Durable Object", issues: [220] },
			{ text: "Reactions: work that runs when events arrive", issues: [230, 231, 336] },
			{ text: "Work on a schedule, once per period", issues: [674] },
			{ text: "The newest N, and filters on part of a field", issues: [560] },
			{ text: "A query reports what it read", issues: [552] },
		],
	},
	{
		key: "serverless",
		title: "Serverless",
		question: "Can I run it without a server?",
		lines: [
			{ text: "AWS: the Postgres store on a function", issues: [207, 208] },
			{ text: "AWS: projectors drained from the wake's queues", issues: [209] },
			{ text: "Cloudflare: one unit per Durable Object", issues: [218, 219, 221, 233, 335] },
			{ text: "Cloudflare: Postgres through Hyperdrive", issues: [224] },
			{ text: "A new warm query is filled before the deploy returns", issues: [673, 210] },
			{ text: "Alarms when projectors fall behind", issues: [211] },
			{ text: "Deploy from the command line, without Alchemy", issues: [212] },
		],
	},
	{
		key: "identity",
		title: "Identity and access",
		question: "Can people sign in, and can I limit what they see?",
		lines: [
			{ text: "Secrets kept out of stored events", issues: [251] },
			{ text: "Clearer names for actors and sign-in", polish: true, issues: [502, 538] },
			{ text: "Sign-in by emailed code or magic link", issues: [249, 250, 256, 257] },
			{ text: "Permissions checked on every command", issues: [237, 238, 239, 263] },
			{ text: "Queries show only what the reader may see", issues: [242, 265] },
			{ text: "One tenant never sees another's data", issues: [262] },
			{ text: "Personal data encrypted and erasable", issues: [258, 259, 260] },
		],
	},
	{
		key: "agents",
		title: "Agents and tools",
		question: "Can agents and the command line use it safely?",
		lines: [
			{ text: "Serve over RPC, HTTP and MCP", issues: [], done: true },
			{ text: "An agent proposes, a person confirms the write", issues: [], done: true },
			{ text: "causalog inspect explains a query", issues: [206] },
			{ text: "Reactions in the command explorer", issues: [232] },
		],
	},
	{
		key: "publishing",
		title: "Publishing",
		question: "Can someone install it from npm?",
		lines: [
			{ text: "Names frozen into stored data and the wire", issues: [364] },
			{ text: "On npm, published from CI with provenance", issues: [347, 348] },
			{ text: "0.1 and 0.2 tagged, with changelogs", issues: [349] },
		],
	},
]
