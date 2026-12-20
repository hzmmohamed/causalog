/**
 * Queries whose answers are not plain JSON (#206, `causalog inspect --params`):
 * `latest` answers an `Option` (`null` on the wire, DR-77), and `all` holds one
 * beside a `set`. The library of `fixture.ts`, with no commands.
 */
import { Model } from "causalog"

import { libraryRegistry } from "./fixture.js"

const { Query, Filter } = Model.kit(libraryRegistry)

/** The title of the book added last, if any. */
export const LastTitle = Query.make("LastTitle", {
	description: "The title of the book added last, if any.",
	params: {},
	sources: () => Filter.tag("BookAdded"),
	fold: (f) => f.latest("BookAdded", "payload.title"),
})

/** The titles on the shelf, and the one added last. */
export const Shelf = Query.make("Shelf", {
	description: "The titles on the shelf, and the one added last.",
	params: {},
	sources: () => Filter.tag("BookAdded"),
	fold: (f) => f.all({ titles: f.set("BookAdded", "payload.title"), last: f.latest("BookAdded", "payload.title") }),
})

export const library = Model.make("Library", { events: libraryRegistry, commands: [], queries: [LastTitle, Shelf] })
