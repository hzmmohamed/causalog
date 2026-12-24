/** @effect-diagnostics floatingEffect:skip-file */
// Type tests for Q02: a query's fold takes a kit typed by its sources' events,
// so a fold over `Filter.tag(["BookLoaned", "BookReturned"])` sees only those
// events and their payload and backlink types. Checked by `pnpm typecheck`.

import { Effect, Match, Schema as S } from "effect"

import * as Accelerate from "../Accelerate.js"
import * as Queries from "../Queries.js"
import { queryKit } from "../Query.js"
import { libraryRegistry } from "./libraryFixture.js"

import type { EventStoreReader } from "../EventStore.js"
import type { InputInvalid } from "../InputInvalid.js"
import type { StorageFailure } from "../StoreErrors.js"
import type { EventIdBrand } from "../GraphNode.js"
import type { Position, PositionAhead, PositionFromAnotherInstance } from "../Position.js"
import type { Answer } from "../Queries.js"
import type { AnswerOf, ParamsOf, QueryBoundExceeded } from "../Query.js"

const { Query, Filter, Id } = queryKit(libraryRegistry)

const params = { book: Id("BookAdded") }

// The step's event is exactly the sources' events.
Query.make("Tags", {
	description: "Counts a book's loans and returns.",
	params,
	sources: ({ book }) =>
		Filter.tag(["BookLoaned", "BookReturned"]).tracesTo(book, { anyRole: "BookAdded" }),
	fold: (f) =>
		f.reduce(0, (n, event) => {
			const tag: "BookLoaned" | "BookReturned" = event.tag
			// @ts-expect-error -- "BookAdded" is not among the sources' tags
			const notASource: "BookAdded" = event.tag
			void notASource
			if (event.tag === "BookReturned") {
				const loan: EventIdBrand<"BookLoaned"> = event.backlinks.loan
				void loan
			} else {
				const book: EventIdBrand<"BookAdded"> = event.backlinks.book
				void book
				// @ts-expect-error -- a loan has no `loan` backlink
				void event.backlinks.loan
			}
			void tag
			return n + 1
		}),
})

// A payload is the tag's payload type: a fold over books sees `title`.
Query.make("Titles", {
	description: "The Titles query.",
	params: {},
	sources: () => Filter.tag("BookAdded"),
	fold: (f) =>
		f.list((event) => {
			const title: string = event.payload.title
			// @ts-expect-error -- a book's payload has no `name`
			void event.payload.name
			return title
		}),
})

// `Match.exhaustive` checks inside the fold: both tags handled.
Query.make("Exhaustive", {
	description: "The Exhaustive query.",
	params: {},
	sources: () => Filter.or(Filter.tag("BookLoaned"), Filter.tag("BookReturned")),
	fold: (f) =>
		f.reduce(0, (n, event) =>
			Match.value(event).pipe(
				Match.discriminators("tag")({ BookLoaned: () => n + 1, BookReturned: () => n - 1 }),
				Match.exhaustive
			)
		),
})

// A tag outside the registry does not compile.
// @ts-expect-error -- "Unknown" is not a tag of the registry
Filter.tag("Unknown")

// An Id of a tag outside the registry does not compile.
// @ts-expect-error -- "Unknown" is not a tag of the registry
Id("Unknown")

// The answer and the parameters are typed.
const OpenCount = Query.make("OpenCount", {
	description: "How many times a book was loaned.",
	params,
	sources: ({ book }) => Filter.tag("BookLoaned").tracesTo(book, { via: "book" }),
	fold: (f) => f.count(),
})
const answer: number = null as unknown as AnswerOf<typeof OpenCount>
const p: { readonly book: EventIdBrand<"BookAdded"> } = null as unknown as ParamsOf<typeof OpenCount>
void answer
void p

declare const book: EventIdBrand<"BookAdded">
const run: Effect.Effect<
	Answer<number>,
	StorageFailure | PositionFromAnotherInstance | QueryBoundExceeded | InputInvalid,
	EventStoreReader
> = Queries.run(
	OpenCount,
	{ book }
)
// The frontier is a store position (T27a).
const frontier: Position = null as unknown as Answer<number>["frontier"]
void frontier
void run

// Read-your-writes (Q03): a command's result is a token; only `after` can fail with `PositionAhead`.
declare const token: { readonly position: Position; readonly ids: ReadonlyArray<string> }
const afterRun: Effect.Effect<
	Answer<number>,
	StorageFailure | PositionFromAnotherInstance | PositionAhead | QueryBoundExceeded | InputInvalid,
	EventStoreReader
> = Queries.run(OpenCount, { book }, { after: token })
void afterRun
// @ts-expect-error -- `after` and `upTo` are exclusive: an answer as of a frontier may miss the write
Queries.run(OpenCount, { book }, { after: token, upTo: frontier })

// @ts-expect-error -- the parameter is a book id, not a loan id
Queries.run(OpenCount, { book: null as unknown as EventIdBrand<"BookLoaned"> })

void Effect.void

// A query says what it is: `description` is required.
// @ts-expect-error -- a query without a description does not compile
Query.make("Undescribed", {
	params: {},
	sources: () => Filter.tag("BookAdded"),
	fold: (f) => f.count(),
})

// Plain fields are the parameters; `{}` is none.
const NoParams = Query.make("BooksAdded", {
	description: "How many books were added.",
	params: {},
	sources: () => Filter.tag("BookAdded"),
	fold: (f) => f.count(),
})
export const noParams: {} = null as unknown as ParamsOf<typeof NoParams>

// A schema is accepted too (the escape hatch for parameters that are not plain fields).
const ViaSchema = Query.make("ViaSchema", {
	description: "How many times a book was loaned, with a schema for parameters.",
	params: S.Struct({ book: Id("BookAdded") }),
	sources: ({ book }) => Filter.tag("BookLoaned").tracesTo(book, { via: "book" }),
	fold: (f) => f.count(),
})
export const viaSchema: { readonly book: EventIdBrand<"BookAdded"> } = null as unknown as ParamsOf<typeof ViaSchema>

// QL05: sources as a template. Its slots are typed as the parameters, so the
// fold kit is typed by the template's events as by the function form's, and a
// slot traces only to its own tag.
Query.make("Template", {
	description: "Counts a book's loans.",
	params,
	sources: { template: (p) => Filter.tag("BookLoaned").tracesTo(p.book, { via: "book" }) },
	fold: (f) =>
		f.reduce(0, (n, event) => {
			const tag: "BookLoaned" = event.tag
			const book: EventIdBrand<"BookAdded"> = event.backlinks.book
			void tag
			void book
			return n + 1
		}),
})

Query.make("TemplateWrongTag", {
	description: "Traces a loan id along the path to a book.",
	params: { loan: Id("BookLoaned") },
	sources: {
		// @ts-expect-error -- the slot is an id of BookLoaned, and "book" leads to BookAdded
		template: (p) => Filter.tag("BookLoaned").tracesTo(p.loan, { via: "book" }),
	},
	fold: (f) => f.count(),
})

Query.make("TemplateUnknownParam", {
	description: "Names a parameter it does not declare.",
	params,
	sources: {
		// @ts-expect-error -- no parameter "loan"
		template: (p) => Filter.tag("BookReturned").tracesTo(p.loan, { via: "loan" }),
	},
	fold: (f) => f.count(),
})

// #461: a query's accelerator answers the fold's type.
Query.make("CountedFast", {
	description: "Counts a book's loans, in SQL.",
	params,
	sources: ({ book }) => Filter.tag("BookLoaned").tracesTo(book, { via: "book" }),
	fold: (f) => f.reduce(0, (n: number) => n + 1),
	accelerate: Accelerate.sql((ctx) => {
		const dialect: "postgres" | "sqlite" = ctx.dialect
		const upTo: Position = ctx.upTo
		void dialect
		void upTo
		return Effect.succeed(0)
	}),
})

Query.make("CountedWrong", {
	description: "Counts a book's loans, in SQL that answers text.",
	params,
	sources: ({ book }) => Filter.tag("BookLoaned").tracesTo(book, { via: "book" }),
	fold: (f) => f.reduce(0, (n: number) => n + 1),
	// @ts-expect-error -- the accelerator must answer the fold's type (a number)
	accelerate: Accelerate.sql(() => Effect.succeed("zero")),
})
