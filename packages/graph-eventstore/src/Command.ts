/**
 * A command as one definition object (AE05, DR-68): its fields read as a
 * sentence, and it builds the same {@link CommandDefinition} the pipeline
 * runs (decode, capture a context, check requirements, run the handler,
 * append, retry). Made from a kit, `Model.kit(registry).Command.make`:
 *
 *     export const AssignPackage = Command.make("AssignPackage", {
 *       description: "Assigns a package to a courier; refused if it is assigned already.",
 *       offline: false,
 *       input: { package: Id.existing("PackageRegistered"), courier: Id.existing("CourierOnboarded") },
 *       requires: (input) => [PackageIsUnassigned.for({ pkg: input.package })],
 *       emits: ["PackageAssigned"],
 *       handle: (input, chain) =>
 *         chain.add("assignment", {
 *           tag: "PackageAssigned",
 *           payload: {},
 *           backlinks: { package: input.package, courier: input.courier },
 *         }),
 *     })
 *
 * It reads: AssignPackage, online only, takes a package and a courier that
 * exist, requires that the package is unassigned, emits PackageAssigned, and
 * handles its input by adding the assignment.
 *
 * **Required:** `description`, `offline`, `input`, `emits`, `handle`.
 * **Optional:** `requires` (default: none), `reads` (default: none),
 * `advisory`, `reply`, `retryOnConflict`, `limits`. Leaving a required one
 * out does not compile.
 *
 * @module
 */
import { Effect, Schema as S } from "effect"

import { CommandRegistry } from "./CommandRegistry.js"

import type {
	CommandDefinition,
	CommandLimits,
	EmitsWithin,
	SatisfiedChain,
} from "./CommandBuilder.js"
import type { ErrorTypeNamesOf, MaterializedContext } from "./CommandRegistry.js"
import type { DraftEventChain } from "./DraftEventChain.js"
import type { EmittableTag, SealedEventRegistry } from "./EventRegistry.js"
import type { FilterExpr } from "./LineageEventFilter.js"
import type { AdvisoryRead } from "./ReadContext.js"
import type * as Requirement from "./Requirement.js"

type Tags<Reg extends SealedEventRegistry> = keyof Reg["events"] & string

/** The input's fields: schemas the library makes the struct of (an id field may look the store up). */
export type InputFields = S.Struct.Fields

/** The command's input, decoded: what `requires`, `reads` and `handle` are given. */
export type InputType<In extends InputFields> = S.Struct<In>["Type"]

/** The value `reply` declares (`undefined` without one). */
export type ReplyType<RS> = RS extends S.Top ? S.Schema.Type<RS> : undefined

/** The reads a command declares besides its requirements, by key. */
export type Reads<Reg extends SealedEventRegistry> = Readonly<Record<string, FilterExpr<Reg>>>

/** The errors the requirements a `requires` list holds may refuse with. */
export type ErrorsOfRequires<Rs extends ReadonlyArray<Requirement.AnyBound>> = Rs[number] extends infer B
	? B extends Requirement.Bound<any, any, any, infer M, any>
		? ErrorTypeNamesOf<M>
		: never
	: never

/** What `handle` may return, before an Effect: a chain, or `{ chain, reply }`. */
export type Output<Reg extends SealedEventRegistry> =
	| SatisfiedChain<Reg>
	| { readonly chain: SatisfiedChain<Reg>; readonly reply: unknown }

/** The chain in what `handle` returned. */
export type ChainOf<O> = O extends { readonly chain: infer C; readonly reply: unknown } ? C : O

/**
 * `unknown` when `O` is what `handle` must return: the chain, or
 * `{ chain, reply }` when the command declares `reply`, the chain appending
 * only tags in `emits`. Otherwise an object type `O` lacks, so `handle` does
 * not compile, naming what is wrong. When another field is wrong, inference
 * stops before `O` and leaves it {@link Output}, both shapes at once (which no
 * `handle` returns): then `unknown`, so the error is that field's, not
 * `handle`'s. (Tested that way, not as `Output<Reg>` against `O`, which costs
 * the type checker an assignability check over the registry per command.)
 */
export type Handled<O, Emits extends string, Reply> = boolean extends (O extends { readonly chain: unknown; readonly reply: unknown } ? true : false)
	? unknown
	: [Reply] extends [undefined]
	? [O] extends [{ readonly chain: unknown; readonly reply: unknown }]
		? { readonly "handle returns the chain: the command declares no reply": never }
		: EmitsWithin<O, Emits>
	: [O] extends [{ readonly chain: infer C; readonly reply: unknown }]
		? { readonly chain: EmitsWithin<C, Emits>; readonly reply: Reply }
		: { readonly "handle returns { chain, reply }: the command declares a reply": Reply }

/** What `handle` is given besides the input and the chain. */
export interface HandleContext<Reg extends SealedEventRegistry, Q extends Reads<Reg>> {
	/** The events `reads` declared, by key, as the command's context holds them. */
	readonly reads: MaterializedContext<Reg, Q>
}

/**
 * A command's definition. `In` is the input's fields, `Emits` the tags it may
 * append, `O` what `handle` returns (its chain, and its reply), `Rs` the requirements `requires`
 * lists, `Q` the reads, `RS` the reply schema and `R` the services `handle`
 * reads.
 */
export interface Definition<
	Reg extends SealedEventRegistry,
	In extends InputFields,
	Emits extends Tags<Reg>,
	O,
	Rs extends ReadonlyArray<Requirement.AnyBound>,
	Q extends Reads<Reg>,
	RS extends S.Top | undefined,
	R,
> {
	/** Required: one sentence; the OpenAPI operation's and the MCP tool's description. */
	readonly description: string
	/**
	 * Required: whether the command may be decided on a replica that cannot
	 * reach the others (V07). The under-merge check (`laws/Replicas.ts`)
	 * reads it.
	 */
	readonly offline: boolean
	/**
	 * Required: the input, as plain fields; the library makes the struct. An
	 * id the store must hold is `Id.existing(tag)`; `Id(tag)` looks nothing up.
	 */
	readonly input: In
	/**
	 * Optional (default: none): the requirements, each for parameters taken
	 * from the input: `requires: (input) => [PackageIsUnassigned.for({ pkg: input.package })]`.
	 * Every one is checked against the snapshot the command decides on; one
	 * that does not hold refuses the command with its error, which is in the
	 * command's type.
	 *
	 * **The list is the same for every input; only the parameters differ**
	 * (DR-69). The library calls `requires` once, when the command is defined,
	 * with a stand-in input, to read the requirements' names (the Api's error
	 * documentation and `Verify`'s declared outcomes read them); so it must not
	 * branch on the input. A run whose list names other requirements, or names
	 * them in another order, dies with a defect naming the command. A
	 * requirement is listed at most once.
	 */
	readonly requires?: (input: InputType<In>) => Rs
	/**
	 * Optional (default: none): events the handler reads besides its
	 * requirements' (today's `.query`), by key, as filters from the input; an
	 * event by its id is `Filter.tag(tag).only(id)`. They are read in the
	 * command's snapshot and pinned like a requirement's reads; `handle` gets
	 * them as `{ reads }`.
	 */
	readonly reads?: (input: InputType<In>) => Q
	/**
	 * Optional: the reads left out of the conflict check at append, by `reads`
	 * key or requirement name, each with why (`AdvisoryRead`): an event they
	 * match landing after the snapshot does not fail the command. Only for
	 * facts a command cannot hold anyway (an app's version, a device's state);
	 * misused, it turns a requirement into a check-then-act race.
	 */
	readonly advisory?: Readonly<Partial<Record<keyof Q | Rs[number]["requirement"]["name"], AdvisoryRead>>>
	/** Required: every tag the command may append. A deprecated tag does not compile. */
	readonly emits: ReadonlyArray<Emits>
	/**
	 * Required: the events, from the input. Returns the chain, or an Effect of
	 * it when it reads a service (`Effect.service(Courier)`): the service then
	 * joins what running the command needs. With `reply`, returns
	 * `{ chain, reply }` (or an Effect of it).
	 */
	readonly handle: (
		input: InputType<In>,
		chain: DraftEventChain<Reg, {}, {}>,
		context: HandleContext<Reg, Q>
	) =>
		| (O & Handled<O, Emits, ReplyType<RS>>)
		| Effect.Effect<O & Handled<O, Emits, ReplyType<RS>>, never, R>
	/**
	 * Optional: a typed value `handle` produces besides its chain (a link to
	 * show once, say), returned by `execute` as `reply`.
	 */
	readonly reply?: RS
	/**
	 * Optional (default: 0): re-runs of the whole pipeline (decode,
	 * requirements, context, handler, append) on an `OptimisticLockError`;
	 * every run reads a fresh context.
	 */
	readonly retryOnConflict?: number
	/** Optional: how many requirements run at once, and the row budget of the context's memo. */
	readonly limits?: CommandLimits
}

/**
 * `make` as a kit gives it, typed by the kit's registry. It builds today's
 * {@link CommandDefinition}, which the model, the Api, `Verify` and `Story` take.
 */
export type Make<Reg extends SealedEventRegistry> = <
	const Name extends string,
	In extends InputFields,
	const Emits extends EmittableTag<Reg> & Tags<Reg>,
	O extends Output<Reg>,
	const Rs extends ReadonlyArray<Requirement.AnyBound> = readonly [],
	Q extends Reads<Reg> = {},
	RS extends S.Top | undefined = undefined,
	R = never,
>(
	name: Name,
	definition: Definition<Reg, In, Emits, O, Rs, Q, RS, R>
) => CommandDefinition<
	Reg,
	S.Struct<In>,
	DraftEventChain.InferDefined<ChainOf<O>>,
	ReplyType<RS>,
	R,
	Name,
	Emits,
	ErrorsOfRequires<Rs>
>

/**
 * A stand-in for a command's input, to read the list `requires` returns once,
 * when the command is defined: every property of it is itself, so
 * `input.package` and `input.a.b` are defined.
 */
const standIn: unknown = new Proxy(() => undefined, {
	get: (_, key) => (typeof key === "symbol" ? undefined : standIn),
})

const namesOf = (list: ReadonlyArray<Requirement.AnyBound>): ReadonlyArray<string> =>
	list.map((bound) => bound.requirement.name)

/**
 * The command `name`, typed by `registry`'s events (a kit's `Command.make`
 * passes its registry).
 */
export const make = <Reg extends SealedEventRegistry>(
	registry: Reg,
	name: string,
	definition: Definition<Reg, InputFields, Tags<Reg>, unknown, ReadonlyArray<Requirement.AnyBound>, Reads<Reg>, S.Top | undefined, unknown>
): CommandDefinition<Reg> => {
	const { requires, reads, advisory = {}, reply, retryOnConflict, limits } = definition
	const listed = requires === undefined ? [] : requires(standIn as never)
	const names = namesOf(listed)
	const twice = names.filter((required, index) => names.indexOf(required) !== index)
	if (twice.length > 0)
		throw new Error(`Command "${name}": requires lists ${[...new Set(twice)].join(", ")} more than once`)

	// The pipeline is the builder's (`CommandBuilder.ts`); its types are erased
	// here, and `Make` states them.
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the builder's type state is erased
	let builder: any = new CommandRegistry(registry)
		.defineCommand(name, { offline: definition.offline })
		.withInput(S.Struct(definition.input).annotate({ description: definition.description }) as never)
		.emits(definition.emits as never)

	// The run's list, read once per run (by the first requirement's map) and
	// checked against the one read at definition.
	const runList = new WeakMap<object, ReadonlyArray<Requirement.AnyBound>>()
	const listFor = (input: unknown): ReadonlyArray<Requirement.AnyBound> => {
		const key = typeof input === "object" && input !== null ? input : undefined
		const cached = key === undefined ? undefined : runList.get(key)
		if (cached !== undefined) return cached
		const list = requires!(input as never)
		const now = namesOf(list)
		if (now.length !== names.length || now.some((required, index) => required !== names[index]))
			throw new Error(
				`Command "${name}": requires returned [${now.join(", ")}] for this input, not [${names.join(", ")}] as when it was defined; the list must be the same for every input`
			)
		if (key !== undefined) runList.set(key, list)
		return list
	}
	for (const [index, bound] of listed.entries()) {
		const required = bound.requirement.name
		const why = (advisory as Readonly<Record<string, AdvisoryRead | undefined>>)[required]
		builder = builder.require(
			required,
			bound.requirement,
			(input: unknown) => listFor(input)[index]!.params,
			why === undefined ? undefined : { advisory: why }
		)
	}

	if (reads !== undefined) {
		const advisoryKeys = Object.entries(advisory as Readonly<Record<string, AdvisoryRead | undefined>>).filter(
			([key]) => !names.includes(key)
		)
		builder = builder.query((input: unknown) => {
			const declared = reads(input as never)
			return Object.fromEntries(
				Object.entries(declared).filter(([key]) => !advisoryKeys.some(([advised]) => advised === key))
			)
		})
		for (const [key, why] of advisoryKeys)
			if (why !== undefined)
				builder = builder.query(
					(input: unknown) => {
						const filter = reads(input as never)[key]
						return filter === undefined ? {} : { [key]: filter }
					},
					{ advisory: why }
				)
	}

	if (reply !== undefined) builder = builder.reply(reply)

	builder = builder.handlerEffect(
		(
			{ payload, filterResults }: { readonly payload: unknown; readonly filterResults: { readonly queries: unknown } },
			chain: DraftEventChain<Reg, {}, {}>
		) => {
			const made = definition.handle(payload as never, chain, { reads: filterResults.queries as never })
			return Effect.isEffect(made) ? made : Effect.succeed(made)
		}
	)
	if (retryOnConflict !== undefined) builder = builder.retryOnConflict(retryOnConflict)
	if (limits !== undefined) builder = builder.limits(limits)
	return builder.build() as CommandDefinition<Reg>
}
