/**
 * Rules: statements over every reachable history, as pure data
 * (`docs/evaluation/2026-12-10-alchemy-domain-comparison.md` §3.2 and §3.7).
 * A rule is a predicate over a query's answer; the query's sources are what
 * the rule reads.
 *
 *     export const OneOpenLoanPerBook = Rule.always("OneOpenLoanPerBook", {
 *       over: OpenLoans,          // a query
 *       forEach: "BookAdded",     // one check per book: its id is the query's parameter
 *       holds: (open) => open <= 1,
 *     })
 *
 * - {@link always}: the predicate holds of the answer in every reachable
 *   history.
 * - {@link stable}: a relation between the answer at a downward-closed subset
 *   of a history (a past a replica may hold) and at any larger one: "a
 *   returned loan stays returned".
 * - {@link sometimes}: some reachable history satisfies the predicate (the
 *   shortest is reported).
 *
 * `forEach: tag` checks the rule once per event of that tag, with the event's
 * id as the query's parameter: the query's only parameter field, or the one
 * named by `param`. Without `forEach` the query is run with `{}`.
 *
 * Declarations only: `Model.make` checks them statically (the query's sources
 * and the `forEach` tag are in the registry, the parameter is bound), and
 * `@causalog/testing`'s `laws/Rules.ts` checks them over the command explorer's histories.
 * `underMerge` is read by the under-merge check (`laws/Replicas.ts`).
 *
 * Made from the kit, `const { Rule } = Model.kit(registry)`: `Rule.always(name, …)`.
 *
 * @module
 *
 * @since 0.1.0
 * @public
 */
import type { AnyRegistry } from "./EventRegistry.js"
import type { Query } from "./Query.js"

/**
 * Which statement a rule makes.
 *
 * @since 0.1.0
 * @public
 */
export type Kind = "always" | "stable" | "sometimes"

/**
 * How a rule fares when replicas merge, in the words `Verify`'s report
 * prints: `"holds"` must survive offline decisions; `"needsCoordination"`
 * documents that the commands that can
 * break it run online only.
 *
 * @since 0.1.0
 * @public
 */
export type UnderMerge = "holds" | "needsCoordination"

/**
 * An answer before and after: what a {@link stable} rule relates.
 *
 * @since 0.1.0
 * @public
 */
export interface Transition<A> {
	readonly before: A
	readonly after: A
}

/**
 * A rule: a kind, a query and a predicate over its answers.
 *
 * @since 0.1.0
 * @public
 */
export interface Rule<
	K extends Kind = Kind,
	Name extends string = string,
	P = unknown,
	A = unknown,
	Reg extends AnyRegistry = AnyRegistry,
> {
	readonly _tag: "Rule"
	readonly kind: K
	readonly name: Name
	/** The query whose answer the rule is about; its sources are what the rule reads. */
	readonly over: Query<string, P, A, Reg>
	/** The tag whose events the rule is checked for, each id as the query's parameter. */
	readonly forEach?: keyof Reg["events"] & string
	/** The parameter field the `forEach` id fills; default the query's only field. */
	readonly param?: string
	/** The predicate: of an answer, or of a {@link Transition} for a `stable` rule. */
	readonly holds: (value: K extends "stable" ? Transition<A> : A, params: P) => boolean
	/** How the rule must fare under merge. */
	readonly underMerge?: UnderMerge
}

/**
 * A rule of any kind, name, query or registry.
 *
 * @since 0.1.0
 * @public
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- parameters and answer vary per rule
export type AnyRule = Rule<Kind, string, any, any, any>

type Tags<Reg extends AnyRegistry> = keyof Reg["events"] & string

/**
 * What every kind's definition shares.
 *
 * @since 0.1.0
 * @public
 */
export interface Definition<P, A, Reg extends AnyRegistry> {
	readonly over: Query<string, P, A, Reg>
	readonly forEach?: Tags<Reg>
	readonly param?: keyof P & string
}

const make = <K extends Kind, Name extends string, P, A, Reg extends AnyRegistry>(
	kind: K,
	name: Name,
	definition: Definition<P, A, Reg> & {
		readonly holds: Rule<K, Name, P, A, Reg>["holds"]
		readonly underMerge?: UnderMerge
	}
): Rule<K, Name, P, A, Reg> =>
	Object.freeze({
		_tag: "Rule",
		kind,
		name,
		over: definition.over,
		holds: definition.holds,
		...(definition.forEach === undefined ? {} : { forEach: definition.forEach }),
		...(definition.param === undefined ? {} : { param: definition.param }),
		...(definition.underMerge === undefined ? {} : { underMerge: definition.underMerge }),
	}) as Rule<K, Name, P, A, Reg>

/**
 * The answer satisfies `holds` in every reachable history, for every `forEach` event.
 *
 * @since 0.1.0
 * @public
 */
export const always = <const Name extends string, P, A, Reg extends AnyRegistry>(
	name: Name,
	definition: Definition<P, A, Reg> & {
		readonly holds: (answer: A, params: P) => boolean
		readonly underMerge?: UnderMerge
	}
): Rule<"always", Name, P, A, Reg> => make("always", name, definition)

/**
 * For every downward-closed subset of a reachable history and every larger
 * one, `holds({ before, after })` of the answers there, for every `forEach`
 * event the smaller one holds.
 *
 * @since 0.1.0
 * @public
 */
export const stable = <const Name extends string, P, A, Reg extends AnyRegistry>(
	name: Name,
	definition: Definition<P, A, Reg> & {
		readonly holds: (transition: Transition<A>, params: P) => boolean
		readonly underMerge?: UnderMerge
	}
): Rule<"stable", Name, P, A, Reg> => make("stable", name, definition)

/**
 * Some reachable history has a `forEach` event whose answer satisfies `holds`.
 *
 * @since 0.1.0
 * @public
 */
export const sometimes = <const Name extends string, P, A, Reg extends AnyRegistry>(
	name: Name,
	definition: Definition<P, A, Reg> & {
		readonly holds: (answer: A, params: P) => boolean
	}
): Rule<"sometimes", Name, P, A, Reg> => make("sometimes", name, definition)

/**
 * The kit's `Rule` (`Model.kit(registry).Rule`): {@link always}, {@link stable}
 * and {@link sometimes}, typed by the kit's registry, so `forEach` names one of
 * its tags.
 *
 * @since 0.1.0
 * @public
 */
export interface Kit<Reg extends AnyRegistry> {
	/**
	 * The answer satisfies `holds` in every reachable history, for every `forEach` event.
	 *
	 * **Example** (Stating that a book is lent once at a time)
	 *
	 * ```ts
	 * import { Model } from "causalog"
	 * import { commands, library, LoansOfBook, openLoans, queries, Rule } from "./library.js"
	 *
	 * // Checked once per book, with the book's id as the query's parameter.
	 * const OneLoanAtATime = Rule.always("OneLoanAtATime", {
	 *   over: LoansOfBook,
	 *   forEach: "BookAdded",
	 *   holds: (entries) => openLoans(entries).length <= 1,
	 *   // Two offline desks could each lend the same copy: `LoanBook` runs online.
	 *   underMerge: "needsCoordination",
	 * })
	 *
	 * const Desk = Model.make("Desk", { events: library, commands, queries, rules: [OneLoanAtATime] })
	 * console.log(Desk.rules.map((rule) => `${rule.kind} ${rule.name}`)) // [ 'always OneLoanAtATime' ]
	 * ```
	 *
	 * @since 0.1.0
	 * @public
	 */
	readonly always: <const Name extends string, P, A>(
		name: Name,
		definition: Definition<P, A, Reg> & {
			readonly holds: (answer: A, params: P) => boolean
			readonly underMerge?: UnderMerge
		}
	) => Rule<"always", Name, P, A, Reg>
	/**
	 * `holds({ before, after })` of the answers at every downward-closed subset of a history and a larger one.
	 *
	 * **Example** (Stating that a lent book stays lent)
	 *
	 * ```ts
	 * import { EverLoaned, Rule } from "./library.js"
	 *
	 * // What a replica holds is a past of a larger history: once lent there, lent in every larger one.
	 * const LentStaysLent = Rule.stable("LentStaysLent", {
	 *   over: EverLoaned,
	 *   forEach: "BookAdded",
	 *   holds: ({ before, after }) => !before || after,
	 * })
	 * console.log(LentStaysLent.kind) // stable
	 * ```
	 *
	 * @since 0.1.0
	 * @public
	 */
	readonly stable: <const Name extends string, P, A>(
		name: Name,
		definition: Definition<P, A, Reg> & {
			readonly holds: (transition: Transition<A>, params: P) => boolean
			readonly underMerge?: UnderMerge
		}
	) => Rule<"stable", Name, P, A, Reg>
	/**
	 * Some reachable history has a `forEach` event whose answer satisfies `holds`.
	 *
	 * **Example** (Stating that a book can be lent)
	 *
	 * ```ts
	 * import { EverLoaned, Rule } from "./library.js"
	 *
	 * // Some sequence of commands lends a book: the check reports the shortest one.
	 * const BookCanBeLent = Rule.sometimes("BookCanBeLent", {
	 *   over: EverLoaned,
	 *   forEach: "BookAdded",
	 *   holds: (lent) => lent,
	 * })
	 * console.log(BookCanBeLent.kind) // sometimes
	 * ```
	 *
	 * @since 0.1.0
	 * @public
	 */
	readonly sometimes: <const Name extends string, P, A>(
		name: Name,
		definition: Definition<P, A, Reg> & {
			readonly holds: (answer: A, params: P) => boolean
		}
	) => Rule<"sometimes", Name, P, A, Reg>
}

/**
 * The {@link Kit} of a registry: the three kinds, which read the registry from the query they are over.
 *
 * @since 0.1.0
 * @public
 */
export const kit = <Reg extends AnyRegistry>(): Kit<Reg> => ({ always, stable, sometimes })
