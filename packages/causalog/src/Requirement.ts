/**
 * Requirements: the domain rules a command checks when it decides, whoever
 * the actor is (`.require`). `make` makes one typed by a command registry
 * (from a kit, `Model.kit(registry).Requirement.make`, without the registry
 * argument); a command of another registry may `.require` it. A command
 * whose requirement refuses it fails with that refusal: an error tagged by
 * the name given to `refuse`, which a caller catches by that name
 * (`Effect.catchTag("BookOnLoan", …)`), in process and over a client alike.
 *
 * A requirement is named once and is a condition on a query's answer
 * (`queries.md` §5), with the refusal it gives when the condition does not
 * hold:
 *
 *     export const BookNotOnLoan = Requirement.make("BookNotOnLoan", {
 *       over: OpenLoans,
 *       holds: (loans) => loans.length === 0,
 *       otherwise: refuse("BookOnLoan", "The book is on loan."),
 *     })
 *
 * It reads: BookNotOnLoan, over OpenLoans, holds when there are no loans;
 * otherwise refuse with BookOnLoan. **Required:** `over`, `holds`,
 * `otherwise`. **Optional:** `description` (default: the name), `detail`
 * (the refusal's message, or which refusal, from the answer and the
 * parameters) and `or` (more refusals, for a requirement that checks several
 * rules over one read). The name given to `refuse` stays a literal in the
 * type, so it reaches the command's failure type. `holds` and `detail` take
 * the answer, then the parameters.
 *
 * Its input is the query's parameters: `BookNotOnLoan.for({ book })` is the
 * requirement bound to these parameters (a {@link Bound}), what a command's
 * `requires` lists. Its pinned read is the
 * query's sources, so a command's consistency boundary is exactly what its
 * requirements read; and the command answers the query from the context it
 * captured, never the live store. The same query runs on its own with
 * `Queries.run`.
 *
 * Every requirement is made over a query: `make` without `over` throws. A
 * check of the input alone belongs in the command's input schema, and a check
 * over events is a condition on a query's answer.
 *
 * @module
 *
 * @since 0.1.0
 * @public
 */
import type {
	MaterializedContext,
	RequirementDescription,
	RequirementMetadata,
} from "./CommandRegistry.js"
import type { AnyRegistry } from "./EventRegistry.js"
import type { FilterExpr } from "./LineageEventFilter.js"
import type { Query } from "./Query.js"
import type { Cause } from "effect"
import { Data, Effect, Pipeable, Predicate, Schema as S, Stream } from "effect"

import { ErrorCatalogue } from "./ErrorCatalogue.js"
import { runInOrder } from "./Fold.js"

/**
 * What `detail` answers to pick a refusal or say more: `name` is one of the
 * requirement's refusals (`otherwise`'s or one of `or`'s; absent,
 * `otherwise`), `message` replaces its message, and `subjectId` names the
 * entity the rule ran into (e.g. the existing route a new one would
 * duplicate), so a client can offer it instead.
 *
 * @since 0.1.0
 * @public
 */
export class Refused extends Data.TaggedClass("Refused")<{
	readonly name?: string
	readonly message?: string
	readonly subjectId?: string
}> {}

/**
 * `true` passes; `false` or a `Refused` rejects.
 *
 * @since 0.1.0
 * @public
 */
export type Outcome = boolean | Refused

/**
 * A requirement checked: its outcome, and the answer of its query it was
 * checked against. The command's handler gets the answers by requirement name
 * (`handle(input, chain, { answers })`).
 *
 * @since 0.1.0
 * @public
 */
export interface Checked {
	readonly outcome: Outcome
	readonly answer: unknown
}

/**
 * Another requirement that refused the same run, beside the first (`others`).
 *
 * @since 0.1.0
 * @public
 */
export const OtherRefusal = S.Struct({
	/** The name its requirement gave `refuse`. */
	_tag: S.String,
	/** The requirement's name. */
	requirement: S.String,
	message: S.String,
	/** The entity the rule ran into, when the rule names one. */
	subjectId: S.optional(S.String),
})
export type OtherRefusal = S.Schema.Type<typeof OtherRefusal>

/**
 * A command's refusal: the error its first failed requirement refused with,
 * tagged by the name given to `refuse`. `requirement` names the requirement,
 * `message` says why, `subjectId` names the entity the rule ran into (when it
 * names one), and `others` lists every other requirement that refused the
 * same run, in declaration order. `link` is the refusals' row of the error
 * catalogue.
 *
 * @since 0.1.0
 * @public
 */
export interface Refusal<E extends string = string> extends Cause.YieldableError {
	readonly _tag: E
	readonly requirement: string
	readonly message: string
	readonly subjectId?: string | undefined
	readonly others: ReadonlyArray<OtherRefusal>
	readonly link: string
}

/**
 * Any refusal as it travels, whatever its name: a schema for a surface that
 * does not know which command failed (an agent's `run_operation`). A
 * command's own surface decodes its refusals with their classes instead.
 *
 * @since 0.1.0
 * @public
 */
export const AnyRefusal = S.Struct({
	_tag: S.String,
	requirement: S.String,
	message: S.String,
	subjectId: S.optional(S.String),
	others: S.Array(OtherRefusal),
})

/**
 * One {@link Refusal} per name of `E`: a union a caller narrows with `catchTag`.
 *
 * @since 0.1.0
 * @public
 */
export type RefusalOf<E extends string> = E extends string ? Refusal<E> : never

/**
 * What a refusal is made with.
 *
 * @since 0.1.0
 * @public
 */
export interface RefusalFields {
	readonly requirement: string
	readonly message: string
	readonly subjectId?: string | undefined
	readonly others: ReadonlyArray<OtherRefusal>
}

/**
 * The refusal a requirement gives when it does not hold, as `refuse` makes
 * it: a schema error class (`Schema.TaggedError`) tagged `tag`, so the
 * refusal encodes and decodes and travels as it is, with the message it
 * gives by default and the catalogue's row for refusals (`link`).
 *
 * @since 0.1.0
 * @public
 */
export interface RefusalClass<E extends string = string> {
	new (fields: RefusalFields): Refusal<E>
	/** The name given to `refuse`: the refusal's tag. */
	readonly tag: E
	/** The message the refusal gives unless `detail` says another. */
	readonly defaultMessage: string
	/** The refusals' row of the error catalogue. */
	readonly link: string
}

/** The refusals' row of the error catalogue: every refusal links it. */
const refusalLink: string = ErrorCatalogue.CommandRefused.link

/** Marks the instances of the classes `refuse` makes. */
const RefusalBrand: unique symbol = Symbol.for("causalog/Requirement/Refusal") as never

/**
 * Whether `u` is a requirement's refusal (an instance of a class `refuse` made).
 *
 * @since 0.1.0
 * @public
 */
export const isRefusal = (u: unknown): u is Refusal => Predicate.hasProperty(u, RefusalBrand)

/**
 * A refusal: `otherwise: refuse("PackageAlreadyAssigned", "This package is
 * already assigned.")`. A command it refuses fails with an error tagged
 * `PackageAlreadyAssigned`.
 *
 * @since 0.1.0
 * @public
 */
export const refuse = <const E extends string>(tag: E, message: string): RefusalClass<E> => {
	class Refusal extends S.TaggedError<Refusal>()(tag, {
		requirement: S.String,
		message: S.String,
		subjectId: S.optional(S.String),
		others: S.Array(OtherRefusal),
	}) {
		static readonly tag = tag
		static readonly defaultMessage = message
		static readonly link = refusalLink
		get link(): string {
			return refusalLink
		}
		get [RefusalBrand](): true {
			return true
		}
	}
	// Named as its tag, so a stack trace or a log names the refusal.
	Object.defineProperty(Refusal, "name", { value: tag })
	return Refusal as unknown as RefusalClass<E>
}

/**
 * What every requirement is given beside its condition: the refusal, and an
 * optional description (default: the name).
 *
 * @since 0.1.0
 * @public
 */
export interface Refuses<E extends string, Or extends string = never> {
	/** Required: what the caller is told when the requirement does not hold. */
	readonly otherwise: RefusalClass<E>
	/** Optional: one sentence on the rule; default, the requirement's name. */
	readonly description?: string
	/**
	 * Optional: more refusals, for a requirement that checks several rules over
	 * one read. `detail` names one with `new Refused({ name })`; unnamed, the
	 * refusal is `otherwise`.
	 */
	readonly or?: ReadonlyArray<RefusalClass<Or>>
}

/**
 * The metadata `make` records for a requirement named `Name` refusing with `E` (or one of `Or`).
 *
 * @since 0.1.0
 * @public
 */
export type MetadataOf<Name extends string, E extends string, Or extends string = never> = {
	readonly name: Name
	readonly description: string
	readonly otherwise: RefusalClass<E>
	readonly or: ReadonlyArray<RefusalClass<Or>>
}

const metadataOf = (name: string, refuses: Refuses<string, string>): RequirementMetadata => ({
	name,
	description: refuses.description ?? name,
	otherwise: refuses.otherwise,
	or: refuses.or ?? [],
})

/**
 * A requirement: its description for the layer below (what `.require`
 * takes), its name, the query it is over, and `.for(params)`. `A` is that
 * query's answer.
 *
 * @since 0.1.0
 * @public
 */
export interface Definition<
	I,
	EReg extends AnyRegistry,
	F extends Record<string, FilterExpr<EReg>>,
	M extends RequirementMetadata,
	A = unknown,
> extends RequirementDescription<I, EReg, F, M>, Pipeable.Pipeable {
	readonly name: M["name"]
	readonly over: Query<string, I, A, EReg>
	/**
	 * The requirement for these parameters (its query's): what a command's `requires` lists. A parameter of the wrong
	 * type, such as an id of another tag, does not compile.
	 */
	for(params: I): Bound<I, EReg, F, M, A>
}

/**
 * A requirement with its parameters filled in: `Requirement.for(params)`.
 *
 * @since 0.1.0
 * @public
 */
export interface Bound<
	I,
	EReg extends AnyRegistry,
	F extends Record<string, FilterExpr<EReg>>,
	M extends RequirementMetadata,
	A = unknown,
> {
	readonly _tag: "BoundRequirement"
	readonly requirement: Definition<I, EReg, F, M, A>
	readonly params: I
}

/**
 * A bound requirement of any requirement.
 *
 * @since 0.1.0
 * @public
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the parameters, registry and answer vary per requirement
export type AnyBound = Bound<any, any, any, RequirementMetadata, any>

const named = <
	I,
	EReg extends AnyRegistry,
	F extends Record<string, FilterExpr<EReg>>,
	M extends RequirementMetadata,
	A,
>(
	description: RequirementDescription<I, EReg, F, M> & { readonly over: Query<string, I, A, EReg> }
): Definition<I, EReg, F, M, A> => {
	// `pipe` on the prototype: a requirement's own keys stay its definition.
	const definition: Definition<I, EReg, F, M, A> = Object.assign(Object.create(Pipeable.Prototype) as Pipeable.Pipeable, {
		...description,
		name: description.metadata.name,
		for: (params: I) => ({ _tag: "BoundRequirement" as const, requirement: definition, params }),
	})
	return definition
}

/**
 * A requirement as a condition on a query's answer (`queries.md` §5).
 *
 * @since 0.1.0
 * @public
 */
export interface Over<
	Name extends string,
	P,
	A,
	EReg extends AnyRegistry,
	E extends string = string,
	Or extends string = never,
> extends Refuses<E, Or> {
	/** Required: the query whose answer the condition is on; its parameters are the requirement's input. */
	readonly over: Query<Name, P, A, EReg>
	/** Required: whether the command may go ahead, given the answer as of the command's context. */
	readonly holds: (answer: A, params: P) => boolean
	/**
	 * Optional: the refusal's detail when it does not hold, from the answer and
	 * the parameters: its message, or a `Refused` naming one of `or`'s refusals
	 * (and the subject it ran into, or a message). Absent: `otherwise`, with
	 * its message.
	 */
	readonly detail?: (answer: A, params: P) => string | Refused
}

/**
 * The one filter a requirement over query `Name` reads: the query's sources, keyed by its name.
 *
 * @since 0.1.0
 * @public
 */
export type OverFilters<Name extends string, EReg extends AnyRegistry> = {
	readonly [K in Name]: FilterExpr<EReg>
}

const overQuery = <
	Name extends string,
	P,
	A,
	EReg extends AnyRegistry,
	M extends RequirementMetadata,
>(
	metadata: M,
	{ over: query, holds, detail }: Over<Name, P, A, EReg, string, string>
): Definition<P, EReg, OverFilters<Name, EReg>, M, A> => {
	const validate = (params: P, context: MaterializedContext<EReg, OverFilters<Name, EReg>>) =>
		Effect.map(Stream.runCollect(context[query.name]), (events): Checked => {
			// The context's rows are the sources' events as of the captured
			// context; the answer folds them as `Queries.run` would, once: the
			// handler gets the same answer.
			const answer = runInOrder(query.fold as never, events) as A
			if (holds(answer, params)) return { outcome: true, answer }
			const said = detail?.(answer, params)
			const outcome: Outcome =
				said === undefined ? false : typeof said === "string" ? new Refused({ message: said }) : said
			return { outcome, answer }
		})
	return named({
		_tag: "Requirement",
		metadata,
		inputSchema: query.params,
		over: query,
		definition: (params: P) =>
			Effect.succeed({
				filters: { [query.name]: query.sources(params) } as OverFilters<Name, EReg>,
				validate,
			}),
	})
}

/**
 * A requirement named `name`, typed by the event registry `registry`: the
 * condition on a query's answer,
 * `Requirement.make(registry, "Name", { over, holds, otherwise })`. `over` is
 * required; a call without it throws.
 *
 * @since 0.1.0
 * @public
 */
export function make<
	EReg extends AnyRegistry,
	const Name extends string,
	const QueryName extends string,
	P,
	A,
	const E extends string,
	const Or extends string = never,
>(
	registry: EReg,
	name: Name,
	condition: Over<QueryName, P, A, EReg, E, Or>
): Definition<P, EReg, OverFilters<QueryName, EReg>, MetadataOf<Name, E, Or>, A>
export function make<EReg extends AnyRegistry>(
	_registry: EReg,
	name: string,
	definition: Refuses<string, string> & { readonly over?: unknown }
): Definition<unknown, EReg, OverFilters<string, EReg>, RequirementMetadata> {
	if (definition.over === undefined)
		throw new Error(
			`Requirement "${name}": a requirement is made over a query (\`over\`), with \`holds\` its condition on the answer; give it \`over\`.`
		)
	return overQuery(
		metadataOf(name, definition),
		definition as Over<string, unknown, unknown, EReg, string, string>
	)
}
