/**
 * The model: one registry with the commands and queries over it, checked
 * once, when it is made (`docs/architecture/target-api.md` §2–3, §7).
 *
 * Definitions come from a kit typed by the registry they belong to, never from
 * free functions that would need one global registry:
 *
 *     const { Query, Command, Requirement, Rule, Filter, Id, refuse } = Model.kit(library)
 *
 *     export const OpenLoans = Query.make("OpenLoans", {
 *       description: "The book's open loans.",
 *       params: { book: Id("BookAdded") },
 *       sources: ({ book }) => Filter.tag("BookLoaned", "BookReturned").tracesTo(book, { anyRole: "BookAdded" }),
 *       fold: (f) => f.count(),
 *       bound: { events: 10_000 },
 *     })
 *
 *     export const Library = Model.make("Library", {
 *       events: library, commands: [LoanBook, ReturnBook], queries: [OpenLoans],
 *     })
 *
 * Every kit is typed by the whole registry, so a query or command made from
 * it may name any of the registry's tags.
 *
 * `make` refuses (throws {@link ModelInvalid}) a command that emits, or a
 * query that selects, a tag not in the model's registry. It warns (on
 * `model.warnings`, never thrown) about a query with neither a bound nor a
 * materialisation policy (`queries.md` §6, `Materialize`) and about a query
 * selecting a tag the model marks as held only as stubs on a copy
 * (`BeyondHorizon`, rule 1′).
 * Each rule is checked statically too: its query's sources (probed as a
 * query's are) and its `forEach` tag are in the registry, the parameter its
 * `forEach` id fills is bound, and no rule name is listed twice. Checking a
 * rule over histories is `laws/Rules.ts` in `@causalog/testing`.
 *
 * Imported as a namespace: `Model.kit(registry)`, `Model.make(name, …)`.
 *
 * @module
 *
 * @since 0.1.0
 * @public
 */
import { Data, Option, Pipeable } from "effect"

import type { Effect, Schema as S } from "effect"

import * as Command from "./Command.js"
import { queryKit } from "./Query.js"
import { sourceTags } from "./QueryProbe.js"
import { keyPathSteps } from "./ReducerSql.js"
import * as Requirement from "./Requirement.js"
import * as Rule from "./Rule.js"
import { bindingOf } from "./RuleParams.js"
import { existingId } from "./StoreSchemas.js"

import type {
	AnyCommandDefinition,
	AnyCommands,
	CommandsByName,
	RequirementDescription,
	RequirementMetadata,
} from "./CommandRegistry.js"
import type * as Actor from "./Actor.js"
import type { CommandDefinition } from "./CommandBuilder.js"
import type { EventStoreReader } from "./EventStore.js"
import type { EventId } from "./GraphNode.js"
import type { AnyRegistry } from "./EventRegistry.js"
import type { Query, QueryKit } from "./Query.js"
import type { AnyQuery } from "./QueryRegistry.js"

// ============================================================================
// Kit
// ============================================================================

/**
 * Everything a domain defines, typed by its registry: `Query`, `Filter` and
 * `Id` (the query kit), `Command`, `Requirement` and `Rule`. The root exports
 * none of them as a value: definitions come from the kit, running from the root.
 *
 * @since 0.1.0
 * @public
 */
export interface Kit<Reg extends AnyRegistry> extends Omit<QueryKit<Reg>, "Id"> {
	/**
	 * The schema of an id of a tag: `Id(tag)` is a typed id and looks nothing
	 * up (for query parameters); `Id.existing(tag)` decodes only if the store
	 * holds an event of that tag (for command inputs).
	 *
	 * **Example** (Parsing a book's id from a request)
	 *
	 * ```ts
	 * import { Id } from "./library.js"
	 *
	 * const BookId = Id("BookAdded")
	 *
	 * const book = BookId.parseSync("bciqptn72i7lhsn2ntcgwlsdrmqhidqxnsodgqdwpybcd5ffvcsi4jjy")
	 * console.log(book) // bciqptn72i7lhsn2ntcgwlsdrmqhidqxnsodgqdwpybcd5ffvcsi4jjy
	 *
	 * try {
	 *   BookId.parseSync("not an id")
	 * } catch (error) {
	 *   console.log((error as Error).name) // InputInvalid
	 * }
	 * ```
	 *
	 * @since 0.1.0
	 * @public
	 */
	readonly Id: QueryKit<Reg>["Id"] & {
		/**
		 * The schema of an id that decodes only if the store holds an event of `tag`: a command's input names an
		 * event this way. It requires the store's reader (`EventStoreReader`), which a store's layer provides.
		 *
		 * **Example** (Decoding an id only if the store holds its event)
		 *
		 * ```ts
		 * import { Effect, Exit, Schema as S } from "effect"
		 * import { Actor, Commands } from "causalog"
		 * import { Memory } from "causalog/memory"
		 * import { BookAdded, Id, library } from "./library.js"
		 *
		 * const program = Effect.gen(function* () {
		 *   const { ids } = yield* Commands.run(BookAdded, { title: "Emma", isbn: "978-0141439587" })
		 *   const asBook = yield* Effect.exit(S.decodeUnknownEffect(Id.existing("BookAdded"))(ids.bookAdded))
		 *   const asMember = yield* Effect.exit(S.decodeUnknownEffect(Id.existing("MemberRegistered"))(ids.bookAdded))
		 *   return [Exit.isSuccess(asBook), Exit.isSuccess(asMember)]
		 * })
		 *
		 * Effect.runPromise(program.pipe(Actor.provide(Actor.test()), Effect.provide(Memory.layer(library)))).then(console.log)
		 * // [ true, false ]
		 * ```
		 *
		 * @since 0.1.0
		 * @public
		 */
		readonly existing: <const T extends keyof Reg["events"] & string>(
			tag: T
		) => S.Codec<EventId<T>, string, EventStoreReader>
	}
	/**
	 * @since 0.1.0
	 * @public
	 */
	readonly Command: {
		/**
		 * A command typed by the registry, as one definition object
		 * (`Command.ts`): `Command.make(name, { description, offline, input,
		 * requires, emits, handle })`.
		 *
		 * **Example** (Defining a command that decides nothing)
		 *
		 * ```ts
		 * import { Effect, Schema as S } from "effect"
		 * import { Actor, Commands } from "causalog"
		 * import { Memory } from "causalog/memory"
		 * import { Command, library } from "./library.js"
		 *
		 * const EnrolMember = Command.make("EnrolMember", {
		 *   description: "Registers a member under the name they give.",
		 *   offline: true,
		 *   input: { name: S.String },
		 *   emits: ["MemberRegistered"],
		 *   handle: (input, chain) => chain.add("member", { tag: "MemberRegistered", payload: { name: input.name }, backlinks: {} }),
		 * })
		 *
		 * const program = Effect.map(Commands.run(EnrolMember, { name: "Mary" }), ({ ids }) => Object.keys(ids))
		 * Effect.runPromise(program.pipe(Actor.provide(Actor.test()), Effect.provide(Memory.layer(library)))).then(console.log)
		 * // [ 'member' ]
		 * ```
		 *
		 * @since 0.1.0
		 * @public
		 */
		readonly make: Command.Make<Reg>
		/**
		 * The command derived from a fact (DR-67):
		 * `Command.record("CourierOnboarded", { offline: true })` is named by
		 * the tag, takes the event's payload fields and backlinks, flat, and
		 * appends that one event (`Command.ts`).
		 *
		 * **Example** (Recording a fact from elsewhere)
		 *
		 * ```ts
		 * import { Effect } from "effect"
		 * import { Actor, Commands } from "causalog"
		 * import { Memory } from "causalog/memory"
		 * import { Command, library } from "./library.js"
		 *
		 * // Named by the tag; its input is the event's payload fields and backlinks, flat.
		 * const RecordMember = Command.record("MemberRegistered", { offline: true })
		 * console.log(RecordMember.name) // MemberRegistered
		 *
		 * const program = Effect.map(Commands.run(RecordMember, { name: "Mary" }), ({ ids }) => Object.keys(ids))
		 * Effect.runPromise(program.pipe(Actor.provide(Actor.test()), Effect.provide(Memory.layer(library)))).then(console.log)
		 * // [ 'memberRegistered' ]
		 * ```
		 *
		 * @since 0.1.0
		 * @public
		 */
		readonly record: Command.RecordCommand<Reg>
	}
	/**
	 * @since 0.1.0
	 * @public
	 */
	readonly Requirement: {
		/**
		 * A requirement typed by the registry, as `Requirement.make`: a
		 * condition on a query's answer,
		 * `Requirement.make("Name", { over, holds, otherwise })`. `over` is
		 * required; a call without it throws.
		 *
		 * **Example** (Requiring that a member never borrowed)
		 *
		 * ```ts
		 * import { Effect, Schema as S } from "effect"
		 * import { Actor, Commands } from "causalog"
		 * import { Memory } from "causalog/memory"
		 * import { BookAdded, Command, Id, library, LoansOfMember, MemberRegistered, Requirement, refuse } from "./library.js"
		 *
		 * const NeverBorrowed = Requirement.make("NeverBorrowed", {
		 *   over: LoansOfMember,
		 *   holds: (loans) => loans.length === 0,
		 *   otherwise: refuse("BorrowedBefore", "This member has borrowed before."),
		 * })
		 *
		 * // A command checks it on the member its input names.
		 * const FirstLoan = Command.make("FirstLoan", {
		 *   description: "Lends a book to a member who never borrowed one.",
		 *   offline: false,
		 *   input: { book: Id.existing("BookAdded"), member: Id.existing("MemberRegistered"), day: S.String },
		 *   requires: (input) => [NeverBorrowed.for({ member: input.member })],
		 *   emits: ["BookLoaned"],
		 *   handle: (input, chain) =>
		 *     chain.add("loan", { tag: "BookLoaned", payload: { day: input.day }, backlinks: { book: input.book, member: input.member } }),
		 * })
		 *
		 * const program = Effect.gen(function* () {
		 *   const emma = (yield* Commands.run(BookAdded, { title: "Emma", isbn: "978-0141439587" })).ids.bookAdded
		 *   const persuasion = (yield* Commands.run(BookAdded, { title: "Persuasion", isbn: "978-0141439686" })).ids.bookAdded
		 *   const member = (yield* Commands.run(MemberRegistered, { name: "Mary" })).ids.memberRegistered
		 *   yield* Commands.run(FirstLoan, { book: emma, member, day: "2026-12-14" })
		 *   // Mary has borrowed now: her second first loan is refused.
		 *   return yield* Effect.flip(Commands.run(FirstLoan, { book: persuasion, member, day: "2026-12-15" }))
		 * })
		 *
		 * Effect.runPromise(program.pipe(Actor.provide(Actor.test()), Effect.provide(Memory.layer(library)))).then((refusal) =>
		 *   console.log(refusal._tag, refusal.message)
		 * )
		 * // BorrowedBefore This member has borrowed before.
		 * ```
		 *
		 * @since 0.1.0
		 * @public
		 */
		readonly make: <
				const Name extends string,
				const QueryName extends string,
				P,
				A,
				const E extends string,
				const Or extends string = never,
			>(
				name: Name,
				condition: Requirement.Over<QueryName, P, A, Reg, E, Or>
			) => Requirement.Definition<
				P,
				Reg,
				Requirement.OverFilters<QueryName, Reg>,
				Requirement.MetadataOf<Name, E, Or>,
				A
			>
		/**
		 * A requirement's refusal, as the kit's `refuse`.
		 *
		 * **Example** (Naming a refusal)
		 *
		 * ```ts
		 * import { Requirement } from "./library.js"
		 *
		 * const BookLost = Requirement.refuse("BookLost", "This book is lost.")
		 *
		 * console.log(BookLost.tag) // BookLost
		 * console.log(BookLost.defaultMessage) // This book is lost.
		 * ```
		 *
		 * @since 0.1.0
		 * @public
		 */
		readonly refuse: typeof Requirement.refuse
		/**
		 * A `detail` result naming which of a requirement's refusals applies: `new Requirement.Refused({ name })`.
		 *
		 * @since 0.1.0
		 * @public
		 */
		readonly Refused: typeof Requirement.Refused
		/**
		 * Whether a value is a refusal `refuse` made (a command's domain failure).
		 *
		 * **Example** (Telling a refusal from other failures)
		 *
		 * ```ts
		 * import { Effect } from "effect"
		 * import { Actor, Commands } from "causalog"
		 * import { Memory } from "causalog/memory"
		 * import { BookAdded, LoanBook, library, MemberRegistered, Requirement } from "./library.js"
		 *
		 * const program = Effect.gen(function* () {
		 *   const book = (yield* Commands.run(BookAdded, { title: "Emma", isbn: "978-0141439587" })).ids.bookAdded
		 *   const member = (yield* Commands.run(MemberRegistered, { name: "Mary" })).ids.memberRegistered
		 *   yield* Commands.run(LoanBook, { book, member, day: "2026-12-14" })
		 *   // The book is on loan now: a second loan is refused.
		 *   return yield* Effect.flip(Commands.run(LoanBook, { book, member, day: "2026-12-15" }))
		 * })
		 *
		 * Effect.runPromise(program.pipe(Actor.provide(Actor.test()), Effect.provide(Memory.layer(library)))).then((error) =>
		 *   console.log(Requirement.isRefusal(error), error._tag)
		 * )
		 * // true BookAlreadyLoaned
		 * ```
		 *
		 * @since 0.1.0
		 * @public
		 */
		readonly isRefusal: typeof Requirement.isRefusal
		/**
		 * The schema of a refusal's `others` entry: the other requirements that failed with it.
		 *
		 * @since 0.1.0
		 * @public
		 */
		readonly OtherRefusal: typeof Requirement.OtherRefusal
		/**
		 * Any refusal as it travels, whatever its name: for a surface that does not know which command failed.
		 *
		 * @since 0.1.0
		 * @public
		 */
		readonly AnyRefusal: typeof Requirement.AnyRefusal
	}
	/**
	 * A rule over the registry (`Rule.ts`): `Rule.always(name, { over, forEach,
	 * holds })`, `Rule.stable` or `Rule.sometimes`. `Model.make` checks it.
	 *
	 * @since 0.1.0
	 * @public
	 */
	readonly Rule: Rule.Kit<Reg>
	/**
	 * A requirement's refusal (`Requirement.refuse`): `otherwise: refuse("BookAlreadyLoaned", "This book is on loan.")`.
	 *
	 * **Example** (Refusing with a name a caller can catch)
	 *
	 * ```ts
	 * import { Effect } from "effect"
	 * import { Actor, Commands } from "causalog"
	 * import { Memory } from "causalog/memory"
	 * import { BookAdded, LoanBook, library, MemberRegistered } from "./library.js"
	 *
	 * // `LoanBook`'s requirement says `otherwise: refuse("BookAlreadyLoaned", "This book is on loan.")`.
	 * const program = Effect.gen(function* () {
	 *   const book = (yield* Commands.run(BookAdded, { title: "Emma", isbn: "978-0141439587" })).ids.bookAdded
	 *   const member = (yield* Commands.run(MemberRegistered, { name: "Mary" })).ids.memberRegistered
	 *   yield* Commands.run(LoanBook, { book, member, day: "2026-12-14" })
	 *   return yield* Commands.run(LoanBook, { book, member, day: "2026-12-15" }).pipe(
	 *     Effect.as("lent"),
	 *     Effect.catchTag("BookAlreadyLoaned", (refusal) => Effect.succeed(refusal.message))
	 *   )
	 * })
	 *
	 * Effect.runPromise(program.pipe(Actor.provide(Actor.test()), Effect.provide(Memory.layer(library)))).then(console.log)
	 * // This book is on loan.
	 * ```
	 *
	 * @since 0.1.0
	 * @public
	 */
	readonly refuse: typeof Requirement.refuse
}

/**
 * The kit of `registry`: every definition made from it is typed by it.
 *
 * **Example** (Taking the kit of a registry)
 *
 * ```ts
 * import { Model } from "causalog"
 * import { library } from "./library.js"
 *
 * const { Query, Filter, Id } = Model.kit(library)
 *
 * // Typed by the registry: `Filter.tag` takes only its tags, `via` only the event's backlinks.
 * const LoansTaken = Query.make("LoansTaken", {
 *   description: "How many loans a member took.",
 *   params: { member: Id("MemberRegistered") },
 *   sources: ({ member }) => Filter.tag("BookLoaned").tracesTo(member, { via: "member" }),
 *   fold: (f) => f.count(),
 *   bound: { events: 1_000 },
 * })
 * console.log(LoansTaken.name) // LoansTaken
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const kit = <Reg extends AnyRegistry>(registry: Reg): Kit<Reg> => {
	const queries = queryKit(registry)
	return {
		...queries,
		Id: Object.assign((tag: string) => queries.Id(tag as never), {
			existing: (tag: string) => existingId(registry, tag as never),
		}) as never,
		Command: {
			make: ((name: string, definition: never) => Command.make(registry, name, definition)) as never,
			record: ((tag: string, options: never) => Command.record(registry, tag, options)) as never,
		},
		Requirement: {
			make: ((name: string, definition: Requirement.Refuses<string, string>) =>
				Requirement.make(registry, name, definition as never)) as never,
			refuse: Requirement.refuse,
			Refused: Requirement.Refused,
			isRefusal: Requirement.isRefusal,
			OtherRefusal: Requirement.OtherRefusal,
			AnyRefusal: Requirement.AnyRefusal,
		},
		Rule: Rule.kit<Reg>(),
		refuse: Requirement.refuse,
	}
}

// ============================================================================
// Problems and warnings
// ============================================================================

/**
 * Why `make` refused a model: each problem names what it is about, and says what is wrong in `message`.
 *
 * @since 0.1.0
 * @public
 */
export type ModelProblem =
	| {
			readonly _tag: "CommandEmitsUnknownTag"
			readonly command: string
			readonly tag: string
			readonly message: string
	  }
	| {
			readonly _tag: "QuerySelectsUnknownTag"
			readonly query: string
			readonly tag: string
			readonly message: string
	  }
	| {
			readonly _tag: "DuplicateCommandName"
			readonly command: string
			readonly message: string
	  }
	| {
			readonly _tag: "DuplicateQueryName"
			readonly query: string
			readonly message: string
	  }
	| {
			readonly _tag: "HorizonTagUnknown"
			readonly tag: string
			readonly message: string
	  }
	| {
			readonly _tag: "DuplicateRuleName"
			readonly rule: string
			readonly message: string
	  }
	| {
			/** A rule's query selects a tag not in the registry. */
			readonly _tag: "RuleSelectsUnknownTag"
			readonly rule: string
			readonly query: string
			readonly tag: string
			readonly message: string
	  }
	| {
			readonly _tag: "RuleForEachUnknownTag"
			readonly rule: string
			readonly tag: string
			readonly message: string
	  }
	| {
			/**
			 * A `groupBy` (`reducers.md` §2.2, §6.1) whose inner reducers read a tag
			 * its `via` gives no path for (or a tag-less reducer while a source tag
			 * has none), or a path that does not end at the key's tag.
			 */
			readonly _tag: "ReducerPathMissing"
			readonly query: string
			readonly tag: string
			readonly reason: string
			readonly message: string
	  }
	| {
			/** The rule's `forEach` id fills no parameter of its query. */
			readonly _tag: "RuleParamUnbound"
			readonly rule: string
			readonly reason: string
			readonly message: string
	  }

/**
 * What `make` warns about: the model is usable, but something is likely wrong.
 *
 * @since 0.1.0
 * @public
 */
export type ModelWarning =
	| {
			/** An exposed query with neither a bound nor a materialisation policy (`queries.md` §6). */
			readonly _tag: "QueryUnbounded"
			readonly query: string
			readonly message: string
	  }
	| {
			/** A query that can select tags a copy holds only as stubs: it fails there (rule 1′). */
			readonly _tag: "BeyondHorizon"
			readonly query: string
			readonly tags: ReadonlyArray<string>
			readonly message: string
	  }
	| {
			/**
			 * A query whose fold is a `reduce` (`reducers.md` §6.1): answered by the
			 * reference engine only, with no SQL, no incremental state kept beyond
			 * one process and no witness per field. Legitimate, as an escape hatch.
			 */
			readonly _tag: "QueryFoldUnanalysed"
			readonly query: string
			readonly message: string
	  }
	| {
			/** A query whose sources could not be computed from generated parameters: its tags are unchecked. */
			readonly _tag: "QuerySourcesUnprobed"
			readonly query: string
			readonly message: string
	  }
	| {
			/** A rule's query whose sources could not be computed from generated parameters: its tags are unchecked. */
			readonly _tag: "RuleSourcesUnprobed"
			readonly query: string
			readonly rule: string
			readonly message: string
	  }

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never

/** A problem's fields, before its message. */
type ProblemFields = DistributiveOmit<ModelProblem, "message">

/** The problem, with its message. */
const problem = (fields: ProblemFields): ModelProblem => ({ ...fields, message: problemText(fields) }) as ModelProblem

const problemText = (problem: ProblemFields): string => {
	switch (problem._tag) {
		case "CommandEmitsUnknownTag":
			return `command "${problem.command}" emits "${problem.tag}", which is not in the registry`
		case "QuerySelectsUnknownTag":
			return `query "${problem.query}" selects "${problem.tag}", which is not in the registry`
		case "DuplicateCommandName":
			return `command "${problem.command}" is listed more than once`
		case "DuplicateQueryName":
			return `query "${problem.query}" is listed more than once`
		case "HorizonTagUnknown":
			return `horizon-only tag "${problem.tag}" is not in the registry`
		case "DuplicateRuleName":
			return `rule "${problem.rule}" is listed more than once`
		case "RuleSelectsUnknownTag":
			return `rule "${problem.rule}": its query "${problem.query}" selects "${problem.tag}", which is not in the registry`
		case "RuleForEachUnknownTag":
			return `rule "${problem.rule}": forEach "${problem.tag}" is not in the registry`
		case "RuleParamUnbound":
			return `rule "${problem.rule}": forEach fills no parameter: ${problem.reason}`
		case "ReducerPathMissing":
			return `query "${problem.query}": groupBy over "${problem.tag}": ${problem.reason}`
	}
}

/**
 * `make` refused the model: every problem found, in the order checked.
 *
 * @since 0.1.0
 * @public
 */
export class ModelInvalid extends Data.TaggedError("ModelInvalid")<{
	readonly model: string
	readonly problems: ReadonlyArray<ModelProblem>
}> {
	override get message(): string {
		return `Model "${this.model}" is invalid: ${this.problems.map((problem) => problem.message).join("; ")}.`
	}
}

// ============================================================================
// Model
// ============================================================================

/**
 * A model: a registry, the commands and queries over it, and the rules that
 * must hold. Made by {@link make}, which checks it.
 *
 * @since 0.1.0
 * @public
 */
export interface Model<
	Name extends string = string,
	Reg extends AnyRegistry = AnyRegistry,
	Commands extends AnyCommands = AnyCommands,
	Queries extends ReadonlyArray<AnyQuery> = ReadonlyArray<AnyQuery>,
	Rules extends ReadonlyArray<Rule.AnyRule> = ReadonlyArray<Rule.AnyRule>,
	ActorClass extends Actor.AnyClass | undefined = Actor.AnyClass | undefined,
> extends Pipeable.Pipeable {
	readonly _tag: "Model"
	readonly name: Name
	/** The event registry, given to {@link make} as `events`. */
	readonly events: Reg
	/** The commands by name, built from the list given to {@link make}: `Company.commands.AssignPackage`. */
	readonly commands: Commands
	/** The queries, as listed. Every one is exposed in 0.1. */
	readonly queries: Queries
	/** The rules, checked statically by {@link make}; over histories by `@causalog/testing`'s `laws/Rules.ts`. */
	readonly rules: Rules
	/** The tags a copy of this model holds only as stubs (rule 1′). */
	readonly horizonOnly: ReadonlyArray<string>
	/** What `make` found worth a look, sorted by query then kind. */
	readonly warnings: ReadonlyArray<ModelWarning>
	/** The actor class the commands read (`Actor.Service`), given to {@link make} as `actor`; `undefined` unless given. */
	readonly actor: ActorClass
}

/** The actor classes a command reads (`Courier.app`, `Courier.actor`), from the services its `handle` needs. */
type ActorClassesOf<D> =
	D extends CommandDefinition<any, any, any, any, infer R, any, any, any>
		? Extract<R, Actor.Instance<string, unknown>>
		: never

/**
 * `unknown` when every command reads `actor` or no actor class; otherwise a
 * type the commands cannot meet, naming the other classes they read.
 */
type OneActor<Commands extends ReadonlyArray<AnyCommandDefinition>, ActorClass> = ActorClass extends {
	readonly app: Effect.Effect<any, any, infer Self>
}
	? [Exclude<ActorClassesOf<Commands[number]>, Self>] extends [never]
		? unknown
		: { readonly "a command reads another actor class than the model's": Exclude<ActorClassesOf<Commands[number]>, Self> }
	: unknown

/**
 * Makes a model and checks it. Throws {@link ModelInvalid} when a command
 * emits, or a query selects, a tag not in `events`, when a command or query
 * name is listed twice, when a `horizonOnly` tag is not in `events`, or when a
 * rule fails its static check; returns the model with its `warnings` otherwise.
 *
 * - `events`: the event registry the model is over.
 * - `commands`: every command, as a list (each may be typed by a domain's
 *   own registry); the model holds them by name
 *   (`model.commands.AssignPackage`). Their emitted tags are checked (their
 *   requirements are typed by their own registries).
 * - `queries`: every query the model exposes. Each one's tags are found by
 *   probing its sources with generated parameters; a query no probe reaches
 *   is warned about (`QuerySourcesUnprobed`), not refused.
 * - `rules`: each rule's query sources (probed) and `forEach` tag must be in
 *   `events`, and its `forEach` must fill a parameter (`param`, or the
 *   query's only one); a rule whose query no probe reaches is warned about
 *   (`RuleSourcesUnprobed`).
 * - `horizonOnly`: the tags a copy holds only as stubs; a query that can
 *   select one is warned about (`BeyondHorizon`).
 * - `actor`: the application's actor class (`Actor.Service`), kept as
 *   `model.actor`. Given, a command that reads another actor class through
 *   its `app` or `actor` (`Clerk.app`, `Clerk.actor`) does not compile. Only
 *   those reads are checked: a command that reads the slot itself
 *   (`yield* Clerk`, `Effect.service(Clerk)`) is not, so commands read the
 *   actor through `app` or `actor`.
 *
 * **Example** (Making the guide's model)
 *
 * ```ts
 * import { Model } from "causalog"
 * import { commands, library, OneOpenLoanPerBook, queries } from "./library.js"
 *
 * const Desk = Model.make("Desk", { events: library, commands, queries, rules: [OneOpenLoanPerBook] })
 *
 * console.log(Object.keys(Desk.commands)) // [ 'BookAdded', 'MemberRegistered', 'LoanBook', 'ReturnBook' ]
 * console.log(Desk.warnings) // []
 *
 * try {
 *   Model.make("Desk", { events: library, commands: [...commands, ...commands], queries })
 * } catch (error) {
 *   console.log((error as Error).name) // ModelInvalid
 * }
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const make = <
	const Name extends string,
	Reg extends AnyRegistry,
	const Commands extends ReadonlyArray<AnyCommandDefinition>,
	const Queries extends ReadonlyArray<AnyQuery>,
	const Rules extends ReadonlyArray<Rule.AnyRule> = readonly [],
	ActorClass extends Actor.AnyClass | undefined = undefined,
>(
	name: Name,
	definition: {
		readonly events: Reg
		readonly commands: Commands & OneActor<Commands, ActorClass>
		readonly queries: Queries
		readonly rules?: Rules
		readonly horizonOnly?: ReadonlyArray<keyof Reg["events"] & string>
		readonly actor?: ActorClass
	}
): Model<Name, Reg, CommandsByName<Commands>, Queries, Rules, ActorClass> => {
	const { events: registry, commands: list, queries } = definition
	const known = (tag: string) => Object.hasOwn(registry.events, tag)
	const horizonOnly: ReadonlyArray<string> = [...(definition.horizonOnly ?? [])]
	const problems: Array<ModelProblem> = []
	const warnings: Array<ModelWarning> = []

	for (const tag of horizonOnly) if (!known(tag)) problems.push(problem({ _tag: "HorizonTagUnknown", tag }))

	const commands: Record<string, AnyCommandDefinition> = {}
	for (const command of list as ReadonlyArray<AnyCommandDefinition>) {
		if (Object.hasOwn(commands, command.name)) problems.push(problem({ _tag: "DuplicateCommandName", command: command.name }))
		commands[command.name] = command
		for (const tag of command.emits)
			if (!known(tag)) problems.push(problem({ _tag: "CommandEmitsUnknownTag", command: command.name, tag }))
	}

	const seen = new Set<string>()
	for (const query of queries as ReadonlyArray<Query<string, unknown, unknown>>) {
		if (seen.has(query.name)) problems.push(problem({ _tag: "DuplicateQueryName", query: query.name }))
		seen.add(query.name)

		const probed = sourceTags(query)
		if (Option.isNone(probed))
			warnings.push({
				_tag: "QuerySourcesUnprobed",
				query: query.name,
				message: `query "${query.name}": no generated parameters produced its sources, so its tags are unchecked`,
			})
		else {
			for (const tag of probed.value)
				if (!known(tag)) problems.push(problem({ _tag: "QuerySelectsUnknownTag", query: query.name, tag }))
			const beyond = probed.value.filter((tag) => horizonOnly.includes(tag))
			if (beyond.length > 0)
				warnings.push({
					_tag: "BeyondHorizon",
					query: query.name,
					tags: beyond,
					message: `query "${query.name}" selects ${beyond.map((t) => `"${t}"`).join(", ")}, held only as stubs on a copy: it fails there with BeyondHorizon`,
				})
		}

		if (query.fold.kind === "reduce")
			warnings.push({
				_tag: "QueryFoldUnanalysed",
				query: query.name,
				message: `query "${query.name}" folds with reduce: it is answered by the reference engine only, with no SQL, no incremental state kept beyond one process and no witness per field`,
			})
		problems.push(...groupProblems(query, Option.getOrElse(probed, () => [] as ReadonlyArray<string>)))

		if (query.bound === undefined && query.materialize === undefined)
			warnings.push({
				_tag: "QueryUnbounded",
				query: query.name,
				message: `query "${query.name}" has neither a bound nor a materialisation policy`,
			})
	}

	const ruleNames = new Set<string>()
	for (const rule of (definition.rules ?? []) as ReadonlyArray<Rule.AnyRule>) {
		if (ruleNames.has(rule.name)) problems.push(problem({ _tag: "DuplicateRuleName", rule: rule.name }))
		ruleNames.add(rule.name)

		const probed = sourceTags(rule.over)
		if (Option.isNone(probed))
			warnings.push({
				_tag: "RuleSourcesUnprobed",
				query: rule.over.name,
				rule: rule.name,
				message: `rule "${rule.name}": no generated parameters produced the sources of its query "${rule.over.name}", so its tags are unchecked`,
			})
		else
			for (const tag of probed.value)
				if (!known(tag))
					problems.push(problem({ _tag: "RuleSelectsUnknownTag", rule: rule.name, query: rule.over.name, tag }))

		if (rule.forEach !== undefined && !known(rule.forEach))
			problems.push(problem({ _tag: "RuleForEachUnknownTag", rule: rule.name, tag: rule.forEach }))
		const binding = bindingOf(rule)
		if (binding._tag === "Unbound") problems.push(problem({ _tag: "RuleParamUnbound", rule: rule.name, reason: binding.reason }))
	}

	if (problems.length > 0) throw new ModelInvalid({ model: name, problems })

	const order = (w: ModelWarning) => `${w.query}\u0000${w._tag}\u0000${"rule" in w ? w.rule : ""}`
	// `pipe` on the prototype: a model's own keys stay its definition.
	return Object.freeze(Object.assign(Object.create(Pipeable.Prototype) as Pipeable.Pipeable, {
		_tag: "Model" as const,
		name,
		events: registry,
		commands: Object.freeze(commands) as unknown as CommandsByName<Commands>,
		queries: Object.freeze([...queries]) as unknown as Queries,
		rules: Object.freeze([...(definition.rules ?? [])]) as unknown as Rules,
		horizonOnly: Object.freeze(horizonOnly),
		warnings: Object.freeze(warnings.sort((a, b) => (order(a) < order(b) ? -1 : order(a) > order(b) ? 1 : 0))),
		actor: definition.actor as ActorClass,
	}))
}

/** `ReducerPathMissing` problems of a query whose fold is a `groupBy` (`reducers.md` §2.2, §6.1). */
const groupProblems = (query: Query<string, unknown, unknown>, sourceTagsRead: ReadonlyArray<string>): ReadonlyArray<ModelProblem> => {
	const spec = query.fold.spec
	if (spec?._tag !== "GroupBy") return []
	const problems: Array<ModelProblem> = []
	const missing = (tag: string, reason: string) => problems.push(problem({ _tag: "ReducerPathMissing", query: query.name, tag, reason }))
	for (const [tag, path] of Object.entries(spec.via))
		if (keyPathSteps(query.registry, tag, path.split("."), spec.target).length === 0)
			missing(tag, `the path "${path}" does not lead to "${spec.target}"`)
	const read = ownTags(spec.inner)
	for (const tag of read.tags)
		if (spec.via[tag] === undefined) missing(tag, "an inner reducer reads it, but via gives it no path")
	if (read.tagless)
		for (const tag of sourceTagsRead)
			if (spec.via[tag] === undefined) missing(tag, "a tag-less inner reducer folds it, but via gives it no path")
	return problems
}

/** The tags a spec's reducers fold (revokers aside: a revoker needs no path), and whether one is tag-less. */
const ownTags = (spec: NonNullable<Query["fold"]["spec"]>): { readonly tags: ReadonlyArray<string>; readonly tagless: boolean } => {
	switch (spec._tag) {
		case "All": {
			const parts = Object.values(spec.fields).map(ownTags)
			return { tags: parts.flatMap((p) => p.tags), tagless: parts.some((p) => p.tagless) }
		}
		case "GroupBy":
		case "List":
			return { tags: [], tagless: false }
		default:
			return spec.tag === undefined ? { tags: [], tagless: true } : { tags: [spec.tag], tagless: false }
	}
}
