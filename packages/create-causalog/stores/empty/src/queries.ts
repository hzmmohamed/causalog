// The queries: sources and a fold, https://hzmmohamed.github.io/causalog/guide/queries
import { Filter, Query } from "./commands.ts"

/** Every item, in the order they were added. */
export const Items = Query.make("Items", {
	description: "Every item, in the order they were added.",
	params: {},
	sources: () => Filter.tag("ItemAdded"),
	fold: (f) => f.list((item) => ({ item: item.id, name: item.payload.name })),
	bound: { events: 1_000 },
})

// Next: a query with `params` (an `Id("ItemAdded")`, say) whose sources walk the backlinks with `tracesTo`.

export const queries = [Items] as const
