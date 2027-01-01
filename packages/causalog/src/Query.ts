/**
 * Queries, the one read concept (`docs/architecture/queries.md` §1): a name,
 * parameters, sources (a filter expression computed from the parameters) and
 * a fold. Definitions come from a kit typed by the registry they hang off,
 * never from free functions that would need one global registry:
 *
 *     const { Query, Filter, Id } = Model.kit(library)
 *
 *     export const OpenLoans = Query.make("OpenLoans", {
 *       description: "The book's open loans.",
 *       params: { book: Id("BookAdded") },
 *       sources: ({ book }) => Filter.tag("BookLoaned", "BookReturned").tracesTo(book, { anyRole: "BookAdded" }),
 *       fold: (f) => f.reduce(Loans.empty, Loans.apply),
 *       bound: { events: 10_000 },
 *     })
 *
 * `description` (one sentence) is required: the Api shows it as the query's
 * OpenAPI operation and MCP tool description. `params` are plain fields
 * (`{}` for none), from which the query makes its parameters' struct; a
 * schema (`S.Struct(…)`, or any schema whose type is the parameters) is
 * accepted too, as the escape hatch for parameters that are not a plain
 * struct.
 *
 * `sources` is a function of the parameters. `make` calls it once with a
 * slot in place of each parameter (`query-language.md` §3.5): sources that
 * place a parameter only where an id goes (`tracesTo`, `tracesToAll`,
 * `only`) give the query a template, whose watch shape is read without
 * parameters (`Footprint.of`); sources that read a parameter's value have
 * none and are probed. A run always calls the function, and under
 * `Queries.shadow()` checks it against the filled template.
 *
 * `Queries.run` answers one. `Model.kit` assembles this kit with the
 * command and requirement kits.
 */
import { Cause, Effect, Exit, Pipeable, Schema as S, SchemaIssue } from "effect"

import { EventIdString } from "./EventHash.js"
import * as FilterFns from "./Filter.js"
import { foldKit } from "./Fold.js"
import { InputInvalid } from "./InputInvalid.js"
import { describe } from "./Pattern.js"
import { answerSchema } from "./ReducerSql.js"
import { detect } from "./SourceTemplate.js"

import type { Accelerator } from "./Accelerate.js"
import type { AnyRegistry } from "./EventRegistry.js"
import type { Policy } from "./Materialize.js"
import type { Fold, FoldKit } from "./Fold.js"
import type { EventId } from "./GraphNode.js"
import type { StoredEvent } from "./Event.js"
import type {
	FilterAnd,
	FilterExpr,
	FilterOr,
	TagsOfFilter,
} from "./LineageEventFilter.js"

/** The events a query over sources `F` folds, typed by the registry. */
export type SourceEvent<Reg extends AnyRegistry, F> = StoredEvent<
	Reg,
	TagsOfFilter<F> & keyof Reg["events"] & string
>

/**
 * A query: from parameters of type `P`, sources (a filter expression) folded
 * to an answer of type `A`.
 *
 * @since 0.1.0
 * @public
 */
export interface Query<
	Name extends string = string,
	P = unknown,
	A = unknown,
	Reg extends AnyRegistry = AnyRegistry,
> extends Pipeable.Pipeable {
	readonly _tag: "Query"
	readonly name: Name
	/** One sentence on what it answers: its OpenAPI operation's and MCP tool's description. */
	readonly description: string
	readonly registry: Reg
	/** The parameters' schema (the struct of the plain fields given to `make`). */
	readonly params: S.Top
	/** The filter expression the parameters select. */
	readonly sources: (params: P) => FilterExpr<Reg, keyof Reg["events"] & string>
	/**
	 * The sources as a template, when `make` detected one: the filter
	 * expression the sources return for the parameters' slots, with a slot
	 * wherever a parameter's id goes. Its shape is read without parameters.
	 */
	readonly template?: FilterExpr<Reg, keyof Reg["events"] & string>
	/** How the sources' events, in `(occurredAt, id)` order, become the answer. */
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the event type is the sources', erased here
	readonly fold: Fold<A, any>
	/**
	 * The answer's schema, derived from a fold whose description is data (a
	 * reducer, a `list` of selectors; `reducers.md` §4.6, DR-77): an `Option`
	 * is `null` on the wire. The Api encodes the answer with it. Absent for
	 * `list` of a function and `reduce`, whose answers travel as they are.
	 */
	readonly answer?: S.Top
	/**
	 * The most events the query may fold (`queries.md` §6), if it declares one.
	 * Without a materialisation policy, `run` refuses with
	 * {@link QueryBoundExceeded} when its sources select more up to the
	 * frontier; `Model.make` warns about a query with neither.
	 */
	readonly bound?: QueryBound
	/** Its materialisation policy (`Materialize`), if it declares one: it lifts the bound. */
	readonly materialize?: Policy
	/**
	 * Its own accelerator (`Accelerate.sql`), if it declares one: on a SQL store `run` answers by it instead of
	 * folding the sources' events. Only a `list` or `reduce` fold takes one.
	 */
	readonly accelerate?: Accelerator<A>
	/**
	 * Present on a query read from a declared projector's tables (`Projector.query` in
	 * `@causalog/projection-postgres`): the projector's id and its declaration, as data. Such a query has no fold to
	 * run: only the warm layer that keeps its projector answers it, at the projector's checkpoint, and `run` refuses
	 * it with {@link QueryUnserved} where no layer does. The declaration is part of its fingerprint; the read
	 * function is not (DR-76).
	 */
	readonly declared?: {
		/** The projector's id: its checkpoint is the answer's frontier. */
		readonly projector: string
		/** The projector's declaration (its schema, tables, events and version), as plain data. */
		readonly declaration: unknown
	}
}

/**
 * `Queries.run` was given a query read from a declared projector's tables, and no warm layer in context keeps that
 * projector: there is no table to answer it from, and no fold to answer it otherwise. Provide the layer that keeps
 * it (`Warm.layer` of `@causalog/projection-postgres`, given the model the query is in).
 *
 * **Example** (Telling a missing warm layer apart from the store's failures)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Queries } from "causalog"
 * import type { Query } from "causalog"
 * import type { library } from "./library.js"
 *
 * // A query of the library read from a declared projector's tables (`Projector.query`), defined elsewhere.
 * declare const OpenLoans: Query<"OpenLoans", {}, number, typeof library> & {
 *   readonly declared: { readonly projector: string; readonly declaration: unknown }
 * }
 *
 * // Only a declared query can be refused so: until the host provides its `Warm.layer`.
 * export const openLoans = Queries.run(OpenLoans, {}).pipe(
 *   Effect.catchTag("QueryUnserved", (refusal) => Effect.die(`provide the warm layer that keeps ${refusal.query}`))
 * )
 * ```
 *
 * @since 0.1.0
 * @public
 */
export class QueryUnserved extends S.TaggedError<QueryUnserved>()("QueryUnserved", {
	/** The query's name. */
	query: S.String,
}) {
	get message() {
		return `query "${this.query}" is read from a declared projector's tables, and no warm layer in context keeps it`
	}
}

/**
 * `Queries.run` refused a query whose sources select more events than its
 * `bound` up to the frontier (`queries.md` §6): the query has no
 * materialisation policy, so a cold read that large is refused rather than
 * waited on.
 *
 * @since 0.1.0
 * @public
 */
export class QueryBoundExceeded extends S.TaggedError<QueryBoundExceeded>()("QueryBoundExceeded", {
	/** The query's name. */
	query: S.String,
	/** Its bound: the most events it may fold. */
	bound: S.Int,
}) {
	get message() {
		return `query "${this.query}" would fold more than its bound of ${this.bound} events; give it a materialisation policy or a narrower source`
	}
}

/**
 * Under `Queries.shadow()`, a run's engine (the reducers' SQL, a query's accelerator, a warm table or a fold cache)
 * answered otherwise than the reference fold at the same frontier. A defect: the engine is wrong, so the run dies
 * with it, naming the query and both answers.
 *
 * @since 0.1.0
 * @public
 */
export class ShadowReadDiffered extends S.TaggedError<ShadowReadDiffered>()("ShadowReadDiffered", {
	/** The query's name. */
	query: S.String,
	/** The engine that answered: `"sql"`, `"accelerator"`, `"warm"` or `"foldCache"`. */
	engine: S.Literals(["sql", "accelerator", "warm", "foldCache"]),
	/** The engine's answer. */
	answer: S.Unknown,
	/** The reference fold's answer. */
	reference: S.Unknown,
}) {
	get message() {
		return `query "${this.query}": the ${this.engine} engine answered ${show(this.answer)}, the reference ${show(this.reference)}`
	}
}

const show = (value: unknown): string => {
	try {
		return JSON.stringify(value) ?? String(value)
	} catch {
		return String(value)
	}
}

/** A query's bound (`queries.md` §6): the most source events it folds. */
export interface QueryBound {
	/** A whole number, 0 or more: `Query.make` throws on any other. */
	readonly events: number
}

/**
 * The query names of a query registry (`QueryRegistry`), read structurally so
 * this module need not import it; `never` for anything else.
 */
type QueryNamesIn<R> = R extends { readonly _tag: "QueryRegistry"; readonly queries: infer Qs }
	? keyof Qs & string
	: never

/** Query `N` of registry `R`, or `R` itself when `N` is `never` (a query). */
type QueryAt<R, N> = [N] extends [never]
	? R
	: R extends { readonly _tag: "QueryRegistry"; readonly queries: infer Qs }
		? Qs[N & keyof Qs]
		: never

/**
 * A query's parameters: `ParamsOf<typeof q>`, or `ParamsOf<typeof queries, "Name">`
 * for query `Name` of a query registry.
 *
 * @since 0.1.0
 * @public
 */
export type ParamsOf<Q, N extends QueryNamesIn<Q> = never> =
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the registry varies per query
	QueryAt<Q, N> extends Query<string, infer P, unknown, any> ? P : never

/**
 * A query's answer value: `AnswerOf<typeof q>`, or `AnswerOf<typeof queries, "Name">`
 * for query `Name` of a query registry.
 *
 * @since 0.1.0
 * @public
 */
export type AnswerOf<Q, N extends QueryNamesIn<Q> = never> =
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- `sources` takes the parameters, so `unknown` would not match
	QueryAt<Q, N> extends Query<string, any, infer A, any> ? A : never

type Tags<Reg extends AnyRegistry> = keyof Reg["events"] & string

/** A query's parameters as `make` takes them: plain fields, or a schema (the escape hatch). */
export type ParamsDefinition = S.Struct.Fields | S.Top

/** The parameters' type of `P`, plain fields or a schema. */
export type ParamsType<P extends ParamsDefinition> = P extends S.Top
	? P["Type"]
	: P extends S.Struct.Fields
		? S.Struct<P>["Type"]
		: never

/** The parameters' schema of `params`: the schema itself, or the struct of the fields. */
const paramsSchema = (params: ParamsDefinition): S.Top =>
	S.isSchema(params) ? params : S.Struct(params as S.Struct.Fields)

/** The parameters' names, for a template's slots: plain fields, or a struct schema's; none for another schema. */
const paramNames = (params: ParamsDefinition): ReadonlyArray<string> | undefined => {
	if (!S.isSchema(params)) return Object.keys(params)
	const fields = (params as { readonly fields?: S.Struct.Fields }).fields
	return fields === undefined ? undefined : Object.keys(fields)
}

/**
 * The schema of an id of a tag, as the kit's `Id(tag)` gives it: an `EventId<Tag>` that decodes from its string,
 * with `parse` and `parseSync`, which check the id's form only.
 */
export type IdSchema<Tag extends string> = S.Codec<EventId<Tag>, string> & {
	/** `input` as an id of a `Tag` event, or `InputInvalid` (its `path` empty) when it is not an event id. */
	readonly parse: (input: unknown) => Effect.Effect<EventId<Tag>, InputInvalid>
	/** `input` as an id of a `Tag` event; throws `InputInvalid` when it is not an event id. */
	readonly parseSync: (input: unknown) => EventId<Tag>
}

/**
 * The schema of an id of `tag`: an event id branded by its tag, whose identifier is the tag (an `InputInvalid`
 * names it), with `parse` and `parseSync`.
 */
const idSchema = <Tag extends string>(tag: Tag): IdSchema<Tag> => {
	const schema = EventIdString.pipe(S.brand(tag as never))
	const decode = S.decodeUnknownEffect(schema)
	const parse = (input: unknown): Effect.Effect<EventId<Tag>, InputInvalid> =>
		decode(input).pipe(
			Effect.mapError((error) => {
				const [first] = SchemaIssue.makeFormatterStandardSchemaV1()(error.issue).issues
				return new InputInvalid({
					message: `not an id of a ${tag} event: ${first?.message ?? error.message}`,
					path: [],
				})
			})
		) as unknown as Effect.Effect<EventId<Tag>, InputInvalid>
	const parseSync = (input: unknown): EventId<Tag> => {
		const exit = Effect.runSyncExit(parse(input))
		if (Exit.isSuccess(exit)) return exit.value
		throw Cause.squash(exit.cause)
	}
	return Object.assign(schema, { parse, parseSync }) as unknown as IdSchema<Tag>
}

/** The query kit of one registry: `Query`, `Filter` and `Id` typed by it. */
export interface QueryKit<Reg extends AnyRegistry> {
	/**
	 * @since 0.1.0
	 * @public
	 */
	readonly registry: Reg
	/**
	 * The schema of an id of a tag, `EventId<T>`; it looks nothing up. `Id(tag).parse(text)` turns a string from a
	 * request into an id, failing with `InputInvalid` when it is not an event id's form, and `parseSync` returns
	 * it or throws that error. Neither checks the store: `Id.existing(tag)` does.
	 */
	readonly Id: <const T extends Tags<Reg>>(tag: T) => IdSchema<T>
	/**
	 * @since 0.1.0
	 * @public
	 */
	readonly Filter: {
		/**
		 * One leaf per tag, all narrowed the same way (`Filter.tag`), the tags as
		 * arguments: `Filter.tag("BookLoaned", "BookReturned")`. Narrow it with
		 * `.tracesTo(id, { via })`, `.tracesToAll(ids, { via })`, `.tracesToAny(ids, { via })`, `.only(id, …)`,
		 * `.where({ field: value })`, `.wherePredicate(rule)` and `.within(window)`.
		 *
		 * **Example** (Selecting a book's loans)
		 *
		 * ```ts
		 * import { Effect } from "effect"
		 * import { Actor, Commands, Queries } from "causalog"
		 * import { Memory } from "causalog/memory"
		 * import { BookAdded, Filter, Id, LoanBook, library, MemberRegistered, Query } from "./library.js"
		 *
		 * const TimesLent = Query.make("TimesLent", {
		 *   description: "How many times a book was lent.",
		 *   params: { book: Id("BookAdded") },
		 *   sources: ({ book }) => Filter.tag("BookLoaned").tracesTo(book, { via: "book" }),
		 *   fold: (f) => f.count(),
		 *   bound: { events: 1_000 },
		 * })
		 *
		 * const program = Effect.gen(function* () {
		 *   const book = (yield* Commands.run(BookAdded, { title: "Emma", isbn: "978-0141439587" })).ids.bookAdded
		 *   const member = (yield* Commands.run(MemberRegistered, { name: "Mary" })).ids.memberRegistered
		 *   yield* Commands.run(LoanBook, { book, member, day: "2026-12-14" })
		 *   return (yield* Queries.run(TimesLent, { book })).value
		 * })
		 *
		 * Effect.runPromise(program.pipe(Actor.provide(Actor.test()), Effect.provide(Memory.layer(library)))).then(console.log)
		 * // 1
		 * ```
		 *
		 * @since 0.1.0
		 * @public
		 */
		readonly tag: <const T extends Tags<Reg>>(...tags: ReadonlyArray<T>) => FilterFns.TagFilter<Reg, T>
		/**
		 * Any of the parts (`Filter.or`).
		 *
		 * **Example** (Selecting a book's loans and their returns)
		 *
		 * ```ts
		 * import { Effect } from "effect"
		 * import { Actor, Commands, Queries } from "causalog"
		 * import { Memory } from "causalog/memory"
		 * import { BookAdded, Filter, Id, LoanBook, library, MemberRegistered, Query, ReturnBook } from "./library.js"
		 *
		 * const Movements = Query.make("Movements", {
		 *   description: "How many times a book went out or came back.",
		 *   params: { book: Id("BookAdded") },
		 *   sources: ({ book }) =>
		 *     Filter.or(
		 *       Filter.tag("BookLoaned").tracesTo(book, { via: "book" }),
		 *       Filter.tag("BookReturned").tracesTo(book, { via: "loan.book" })
		 *     ),
		 *   fold: (f) => f.count(),
		 *   bound: { events: 1_000 },
		 * })
		 *
		 * const program = Effect.gen(function* () {
		 *   const book = (yield* Commands.run(BookAdded, { title: "Emma", isbn: "978-0141439587" })).ids.bookAdded
		 *   const member = (yield* Commands.run(MemberRegistered, { name: "Mary" })).ids.memberRegistered
		 *   const { ids } = yield* Commands.run(LoanBook, { book, member, day: "2026-12-14" })
		 *   yield* Commands.run(ReturnBook, { loan: ids.loan })
		 *   return (yield* Queries.run(Movements, { book })).value
		 * })
		 *
		 * Effect.runPromise(program.pipe(Actor.provide(Actor.test()), Effect.provide(Memory.layer(library)))).then(console.log)
		 * // 2
		 * ```
		 *
		 * @since 0.1.0
		 * @public
		 */
		readonly or: <const Fs extends ReadonlyArray<FilterExpr<Reg, Tags<Reg>>>>(
			...filters: Fs
		) => FilterOr<Reg, TagsOfFilter<Fs[number]> & Tags<Reg>> & Pipeable.Pipeable
		/**
		 * Every part at once (`Filter.and`).
		 *
		 * **Example** (Selecting the loans of one book to one member)
		 *
		 * ```ts
		 * import { Filter, Id, Query } from "./library.js"
		 *
		 * const LoansOfBookTo = Query.make("LoansOfBookTo", {
		 *   description: "The days a member borrowed a book.",
		 *   params: { book: Id("BookAdded"), member: Id("MemberRegistered") },
		 *   sources: ({ book, member }) =>
		 *     Filter.and(
		 *       Filter.tag("BookLoaned").tracesTo(book, { via: "book" }),
		 *       Filter.tag("BookLoaned").tracesTo(member, { via: "member" })
		 *     ),
		 *   fold: (f) => f.list((loan) => loan.payload.day),
		 *   bound: { events: 1_000 },
		 * })
		 * console.log(Query.toCypher(LoansOfBookTo))
		 * // MATCH (e:BookLoaned)-[:book]->(:BookAdded {id: $book}), (e)-[:member]->(:MemberRegistered {id: $member})
		 * // RETURN e ORDER BY e.occurredAt, e.id   // list: each e mapped in TypeScript
		 * ```
		 *
		 * @since 0.1.0
		 * @public
		 */
		readonly and: <const Fs extends ReadonlyArray<FilterExpr<Reg, Tags<Reg>>>>(
			...filters: Fs
		) => FilterAnd<Reg, TagsOfFilter<Fs[number]> & Tags<Reg>> & Pipeable.Pipeable
	}
	/**
	 * @since 0.1.0
	 * @public
	 */
	readonly Query: {
		/**
		 * A query. The fold takes a kit typed by the events `sources` selects:
		 * `fold: (f) => f.reduce(init, (s, e) => …)`.
		 *
		 * **Example** (Defining a query and running it)
		 *
		 * ```ts
		 * import { Effect } from "effect"
		 * import { Actor, Commands, Queries } from "causalog"
		 * import { Memory } from "causalog/memory"
		 * import { Filter, Id, library, MemberRegistered, Query } from "./library.js"
		 *
		 * const MemberName = Query.make("MemberName", {
		 *   description: "The name a member registered under.",
		 *   params: { member: Id("MemberRegistered") },
		 *   sources: ({ member }) => Filter.tag("MemberRegistered").only(member),
		 *   fold: (f) => f.reduce("", (_name, event) => event.payload.name),
		 *   bound: { events: 1 },
		 * })
		 *
		 * const program = Effect.gen(function* () {
		 *   const { ids } = yield* Commands.run(MemberRegistered, { name: "Mary" })
		 *   return (yield* Queries.run(MemberName, { member: ids.memberRegistered })).value
		 * })
		 *
		 * Effect.runPromise(program.pipe(Actor.provide(Actor.test()), Effect.provide(Memory.layer(library)))).then(console.log)
		 * // Mary
		 * ```
		 *
		 * @since 0.1.0
		 * @public
		 */
		readonly make: <
			const Name extends string,
			P extends ParamsDefinition,
			F extends FilterExpr<Reg, Tags<Reg>>,
			A,
		>(
			name: Name,
			definition: {
				/** Required: one sentence on what it answers; the OpenAPI operation's and the MCP tool's description. */
				readonly description: string
				/**
				 * Required: the parameters, as plain fields (`{}` for none). A schema
				 * is accepted too, for parameters that are not a plain struct.
				 */
				readonly params: P
				/**
				 * Required: the events the answer is folded from, as a function of
				 * the parameters. Its template is detected from it (see `template`).
				 */
				readonly sources: (params: ParamsType<P>) => F
				/** Required: how they become the answer. */
				readonly fold: (f: FoldKit<SourceEvent<Reg, F>, Reg["events"]>) => Fold<A, SourceEvent<Reg, F>>
				/**
				 * The most events it may fold (`queries.md` §6): without a policy, `run`
				 * refuses beyond it; `Model.make` warns about a query with neither.
				 */
				readonly bound?: QueryBound
				/** Its materialisation policy (`Materialize.lazy()`, `warmOnActivity()`, `alwaysWarm()`): lifts the bound. */
				readonly materialize?: Policy
				/**
				 * Its own SQL (`Accelerate.sql((ctx) => …)`), for a `list` or `reduce` fold: on a SQL store `run`
				 * answers by it. It must give the fold's answer; prove it under `Queries.shadow()`.
				 */
				readonly accelerate?: Accelerator<NoInfer<A>>
			}
		) => Query<Name, ParamsType<P>, A, Reg>
		/**
		 * The query as Cypher/GQL text (`reducers.md` §7): its sources as a `MATCH` pattern with
		 * parameters as `$name`, its fold as the `RETURN`. The Api appends it to the query's description.
		 *
		 * **Example** (Printing a query as a graph pattern)
		 *
		 * ```ts
		 * import { LoansOfMember, Query } from "./library.js"
		 *
		 * console.log(Query.toCypher(LoansOfMember))
		 * // MATCH (e:BookLoaned)-[:member]->(:MemberRegistered {id: $member})
		 * // RETURN e ORDER BY e.occurredAt, e.id   // list: each e mapped in TypeScript
		 * ```
		 *
		 * @since 0.1.0
		 * @public
		 */
		// eslint-disable-next-line @typescript-eslint/no-explicit-any -- any query of this registry
		readonly toCypher: (query: Query<string, any, unknown, Reg>) => string
	}
}

/** The query kit of `registry` (DR-03): definitions typed by it. */
export const queryKit = <Reg extends AnyRegistry>(registry: Reg): QueryKit<Reg> => ({
	registry,
	Id: (tag) => idSchema(tag),
	Filter: {
		tag: (...tags) => FilterFns.tag(registry, ...tags),
		or: (...filters) => FilterFns.or(...filters) as never,
		and: (...filters) => FilterFns.and(...filters) as never,
	},
	Query: {
		make: (name, definition) => {
			const events = definition.bound?.events
			if (events !== undefined && !(Number.isInteger(events) && events >= 0))
				throw new Error(`Query "${name}": bound.events must be a whole number of events (0 or more), not ${events}`)
			const sources = definition.sources as unknown
			// The type takes a function; a cast `{ template }` (the form before) is refused, not read.
			if (typeof sources !== "function")
				throw new Error(
					`Query "${name}": sources must be a function`
				)
			const template = detect<Reg>(name, paramNames(definition.params), sources as (params: never) => unknown)
			const fold = definition.fold(foldKit())
			if (definition.accelerate !== undefined && fold.spec !== undefined && fold.spec._tag !== "List")
				throw new Error(`Query "${name}": only a list or reduce fold takes an accelerator; a reducer's SQL is the store's`)
			// `pipe` on the prototype: a query's own keys stay its definition.
			return Object.assign(Object.create(Pipeable.Prototype) as Pipeable.Pipeable, {
				_tag: "Query" as const,
				name,
				description: definition.description,
				registry,
				params: paramsSchema(definition.params),
				sources: sources as (params: ParamsType<typeof definition.params>) => FilterExpr<Reg, Tags<Reg>>,
				...(template === undefined ? {} : { template }),
				fold,
				...(fold.spec === undefined ? {} : { answer: answerSchema(fold.spec, registry) }),
				...(definition.bound === undefined ? {} : { bound: definition.bound }),
				...(definition.materialize === undefined ? {} : { materialize: definition.materialize }),
				...(definition.accelerate === undefined ? {} : { accelerate: definition.accelerate }),
			})
		},
		toCypher: describe,
	},
})
