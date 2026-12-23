/**
 * Requirements: the domain rules a command checks when it decides, whoever
 * the actor is (`.require`). `make` makes one typed by a command registry
 * (from a kit, `Model.kit(registry).Requirement.make`, without the registry
 * argument); a command of another registry may `.require` it. A
 * command whose requirements refuse it fails with `RequirementFailed`.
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
 * `otherwise`. **Optional:** `description` (default: the name). The error
 * name `refuse` is given stays a literal in the type, so it reaches the
 * command's error union.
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
 */
import type {
	MaterializedContext,
	RequirementDescription,
	RequirementMetadata,
} from "./CommandRegistry.js"
import type { SealedEventRegistry } from "./EventRegistry.js"
import type { FilterExpr } from "./LineageEventFilter.js"
import type { Query } from "./Query.js"
import { Data, Effect, Stream } from "effect"

import { runInOrder } from "./Fold.js"

/**
 * A rejection that names the entity the rule ran into (e.g. the existing route
 * a new one would duplicate), so a client can offer it instead. Returned from
 * `validate` in place of `false`; surfaces as `subjectId` on the error.
 */
export class Refused extends Data.TaggedClass("RequirementRefused")<{
	readonly subjectId?: string
	readonly message?: string
	/** Which of the requirement's declared errors (`errorTypeName`, `alsoRefusesWith`); absent, its own. */
	readonly errorTypeName?: string
}> {}

/** `true` passes; `false` or a `Refused` rejects. */
export type Outcome = boolean | Refused

/**
 * A requirement checked: its outcome, and the answer of its query it was
 * checked against. The command's handler gets the answers by requirement name
 * (`handle(input, chain, { answers })`).
 */
export interface Checked {
	readonly outcome: Outcome
	readonly answer: unknown
}

/**
 * The refusal a requirement gives when it does not hold: the error name a
 * client matches on (a literal in the type, so it reaches the command's error
 * union) and the message it is told.
 */
export interface Refusal<E extends string = string> {
	readonly error: E
	readonly message: string
}

/** A refusal: `otherwise: refuse("PackageAlreadyAssigned", "This package is already assigned.")`. */
export const refuse = <const E extends string>(error: E, message: string): Refusal<E> => ({
	error,
	message,
})

/**
 * What every requirement is given beside its condition: the refusal, and an
 * optional description (default: the name).
 */
export interface Refuses<E extends string, Also extends string = never> {
	/** Required: what the caller is told when the requirement does not hold. */
	readonly otherwise: Refusal<E>
	/** Optional: one sentence on the rule; default, the requirement's name. */
	readonly description?: string
	/**
	 * Optional: more refusals, for a requirement that checks several rules over
	 * one read. A `Refused` names one by its error (`errorTypeName`); unnamed,
	 * the refusal is `otherwise`.
	 */
	readonly alsoRefusesWith?: ReadonlyArray<Refusal<Also>>
}

/** The metadata `make` records for a requirement named `Name` refusing with `E` (and `Also`). */
export type MetadataOf<Name extends string, E extends string, Also extends string = never> = {
	readonly name: Name
	readonly description: string
	readonly errorTypeName: E
	readonly defaultMessage: string
} & ([Also] extends [never]
	? {}
	: {
			readonly alsoRefusesWith: ReadonlyArray<{
				readonly errorTypeName: Also
				readonly defaultMessage: string
			}>
		})

const metadataOf = (name: string, refuses: Refuses<string, string>): RequirementMetadata => ({
	name,
	description: refuses.description ?? name,
	errorTypeName: refuses.otherwise.error,
	defaultMessage: refuses.otherwise.message,
	...(refuses.alsoRefusesWith === undefined
		? {}
		: {
				alsoRefusesWith: refuses.alsoRefusesWith.map((refusal) => ({
					errorTypeName: refusal.error,
					defaultMessage: refusal.message,
				})),
			}),
})

/**
 * A requirement: its description for the layer below (what `.require`
 * takes), its name, the query it is over, and `.for(params)`. `A` is that
 * query's answer.
 */
export interface Definition<
	I,
	EReg extends SealedEventRegistry,
	F extends Record<string, FilterExpr<EReg>>,
	M extends RequirementMetadata,
	A = unknown,
> extends RequirementDescription<I, EReg, F, M> {
	readonly name: M["name"]
	readonly over: Query<string, I, A, EReg>
	/**
	 * The requirement for these parameters (its query's): what a command's `requires` lists. A parameter of the wrong
	 * type, such as an id of another tag, does not compile.
	 */
	for(params: I): Bound<I, EReg, F, M, A>
}

/** A requirement with its parameters filled in: `Requirement.for(params)`. */
export interface Bound<
	I,
	EReg extends SealedEventRegistry,
	F extends Record<string, FilterExpr<EReg>>,
	M extends RequirementMetadata,
	A = unknown,
> {
	readonly _tag: "BoundRequirement"
	readonly requirement: Definition<I, EReg, F, M, A>
	readonly params: I
}

/** A bound requirement of any requirement. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the parameters, registry and answer vary per requirement
export type AnyBound = Bound<any, any, any, RequirementMetadata, any>

const named = <
	I,
	EReg extends SealedEventRegistry,
	F extends Record<string, FilterExpr<EReg>>,
	M extends RequirementMetadata,
	A,
>(
	description: RequirementDescription<I, EReg, F, M> & { readonly over: Query<string, I, A, EReg> }
): Definition<I, EReg, F, M, A> => {
	const definition: Definition<I, EReg, F, M, A> = {
		...description,
		name: description.metadata.name,
		for: (params) => ({ _tag: "BoundRequirement", requirement: definition, params }),
	}
	return definition
}

/**
 * A requirement as a condition on a query's answer (`queries.md` §5).
 */
export interface Over<
	Name extends string,
	P,
	A,
	EReg extends SealedEventRegistry,
	E extends string = string,
	Also extends string = never,
> extends Refuses<E, Also> {
	/** Required: the query whose answer the condition is on; its parameters are the requirement's input. */
	readonly over: Query<Name, P, A, EReg>
	/** Required: whether the command may go ahead, given the answer as of the command's context. */
	readonly holds: (answer: A, params: P) => boolean
	/**
	 * Optional: the refusal's detail when it does not hold: the subject it ran
	 * into, a message, or which of `alsoRefusesWith`. Absent: `otherwise`.
	 */
	readonly fails?: (params: P, answer: A) => Refused
}

/** The one filter a requirement over query `Name` reads: the query's sources, keyed by its name. */
export type OverFilters<Name extends string, EReg extends SealedEventRegistry> = {
	readonly [K in Name]: FilterExpr<EReg>
}

const overQuery = <
	Name extends string,
	P,
	A,
	EReg extends SealedEventRegistry,
	M extends RequirementMetadata,
>(
	metadata: M,
	{ over: query, holds, fails }: Over<Name, P, A, EReg, string, string>
): Definition<P, EReg, OverFilters<Name, EReg>, M, A> => {
	const validate = (params: P, context: MaterializedContext<EReg, OverFilters<Name, EReg>>) =>
		Effect.map(Stream.runCollect(context[query.name]), (events): Checked => {
			// The context's rows are the sources' events as of the captured
			// context; the answer folds them as `Queries.run` would, once: the
			// handler gets the same answer.
			const answer = runInOrder(query.fold as never, events) as A
			const outcome = holds(answer, params) || (fails === undefined ? false : fails(params, answer))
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
 */
export function make<
	EReg extends SealedEventRegistry,
	const Name extends string,
	const QueryName extends string,
	P,
	A,
	const E extends string,
	const Also extends string = never,
>(
	registry: EReg,
	name: Name,
	condition: Over<QueryName, P, A, EReg, E, Also>
): Definition<P, EReg, OverFilters<QueryName, EReg>, MetadataOf<Name, E, Also>, A>
export function make<EReg extends SealedEventRegistry>(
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
