// #500 (API G4d) type tests: `Filter.tag` takes its tags as arguments and nothing else (FL-2), `.where`'s
// operators are typed by the field, and `run`'s `upTo` and `after` take `{ position }` (QR-4).
// `tsgo --noEmit` over this file is the test.
import { Effect } from "effect"

import * as Model from "../Model.js"
import * as Queries from "../Queries.js"
import { Filter } from "./fluentFixture.js"
import { libraryRegistry } from "./libraryFixture.js"

import type { EventIdBrand } from "../GraphNode.js"
import type { Position } from "../Position.js"
import type { Answer } from "../Queries.js"
import type { DateTime } from "effect"

// Several tags, as arguments.
Filter.tag("PackageRegistered", "DepotOpened")
Filter.tag("PackageRegistered", "DepotOpened", "PackageScanned")
// A spread array of tags is the arguments.
declare const tags: ReadonlyArray<"PackageRegistered" | "DepotOpened">
Filter.tag(...tags)

// @ts-expect-error -- the tags are arguments, not an array
Filter.tag(["PackageRegistered", "DepotOpened"])
// @ts-expect-error -- not even an array of one
Filter.tag(["PackageRegistered"])
// @ts-expect-error -- the payload predicate is `.wherePredicate`'s, not an option
Filter.tag("PackageRegistered", { payload: { ">": [{ var: "weight" }, 20] } })
// @ts-expect-error -- the window is `.within`'s, not an option
Filter.tag("PackageRegistered", { occurredAt: {} })
// @ts-expect-error -- a tag the registry does not hold
Filter.tag("PackageRegistered", "Nope")

// `.where`: a value or a comparison, typed by the field.
Filter.tag("PackageRegistered").where({ weight: { gt: 20 } })
Filter.tag("PackageRegistered").where({ ref: "P-1", weight: { gte: 2, lt: 10 } })
Filter.tag("PackageRegistered").where({ ref: { in: ["P-1", "P-2"] }, weight: { ne: 3 } })
// @ts-expect-error -- weight is a number: its comparison takes a number
Filter.tag("PackageRegistered").where({ weight: { gt: "20" } })
// @ts-expect-error -- ref is a string: `in` takes strings
Filter.tag("PackageRegistered").where({ ref: { in: [1, 2] } })
// @ts-expect-error -- not an operator
Filter.tag("PackageRegistered").where({ weight: { between: [1, 2] } })
// @ts-expect-error -- not a field of the payload
Filter.tag("PackageRegistered").where({ height: 2 })

// `.wherePredicate` and `.within` narrow like every other narrowing, in any order.
declare const from: DateTime.Utc
Filter.tag("PackageRegistered")
	.where({ ref: "P-1" })
	.wherePredicate({ ">": [{ var: "weight" }, 1] })
	.within({ from })
	.within({ to: from })

// `upTo` and `after` take `{ position }`: an answer, a command's result, or a bare position wrapped.
const library = Model.kit(libraryRegistry)
const Loans = library.Query.make("Loans", {
	description: "How many times a book was loaned.",
	params: { book: library.Id("BookAdded") },
	sources: ({ book }) => library.Filter.tag("BookLoaned").tracesTo(book, { via: "book" }),
	fold: (f) => f.count(),
})
declare const book: EventIdBrand<"BookAdded">
declare const answer: Answer<number>
declare const position: Position
export const upToAnswer = Queries.run(Loans, { book }, { upTo: answer })
export const upToPosition = Queries.run(Loans, { book }, { upTo: { position } })
export const afterAnswer = Queries.run(Loans, { book }, { after: answer })
// @ts-expect-error -- a bare position is `{ position }`
export const upToBare = Queries.run(Loans, { book }, { upTo: position })
// @ts-expect-error -- a bare position is `{ position }`
export const afterBare = Queries.run(Loans, { book }, { after: position })

void Effect.void
