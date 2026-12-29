/**
 * A command as one definition object (DR-68): its fields read as a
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
 * `unpinned`, `reply`, `retryOnConflict`, `tuning`. Leaving a required one
 * out does not compile.
 *
 * A command that only records a fact is derived from the event's tag
 * (DR-67), `Command.record(tag, { offline, description?, requires? })`:
 *
 *     export const CourierOnboarded = Command.record("CourierOnboarded", { offline: true })
 *
 * Its name is the tag; its input is the event's payload fields and its
 * backlinks, flat (`{ name, depot }`); it appends that one event, named by
 * the tag in camel case (`courierOnboarded`).
 *
 * @module
 *
 * @since 0.1.0
 * @public
 */
import { Effect, Schema as S } from "effect"

import { buildCommand } from "./CommandBuilder.js"
import { declare } from "./DeclaredReads.js"
import { actorPrincipalsOf, backlinkTargets, isWriteOptionalBacklink } from "./EventRegistry.js"
import { existingIdOf } from "./StoreSchemas.js"

import type { DeclaredReads } from "./DeclaredReads.js"
import type {
	CommandDefinition,
	CommandTuning,
	EmitsWithin,
	SatisfiedChain,
} from "./CommandBuilder.js"
import type { AnyBoundRequirement, ErrorTypeNamesOf, MaterializedContext } from "./CommandRegistry.js"
import type { ActorKeysOf, DraftEventChain } from "./DraftEventChain.js"
import type {
	EmittableTag,
	OptionalBacklink,
	WriteOptionalBacklinkKeys,
	WriteRequiredBacklinkKeys,
	AnyRegistry,
	WritePayloadSchema,
} from "./EventRegistry.js"
import type { EventStoreReader } from "./EventStore.js"
import type { DistributedEventId } from "./GraphNode.js"
import type { FilterExpr } from "./LineageEventFilter.js"
import type { AdvisoryRead } from "./ReadContext.js"
import type * as Requirement from "./Requirement.js"

type Tags<Reg extends AnyRegistry> = keyof Reg["events"] & string

/**
 * The input's fields: schemas the library makes the struct of (an id field may look the store up).
 *
 * @since 0.1.0
 * @public
 */
export type InputFields = S.Struct.Fields

/**
 * The command's input, decoded: what `requires`, `reads` and `handle` are given.
 *
 * @since 0.1.0
 * @public
 */
export type InputType<In extends InputFields> = S.Struct<In>["Type"]

/**
 * The value `reply` declares (`undefined` without one).
 *
 * @since 0.1.0
 * @public
 */
export type ReplyType<RS> = RS extends S.Top ? S.Schema.Type<RS> : undefined

/**
 * The reads a command declares besides its requirements, by key.
 *
 * @since 0.1.0
 * @public
 */
export type Reads<Reg extends AnyRegistry> = Readonly<Record<string, FilterExpr<Reg>>>

/**
 * The errors the requirements a `requires` list holds may refuse with.
 *
 * @since 0.1.0
 * @public
 */
export type ErrorsOfRequires<Rs extends ReadonlyArray<Requirement.AnyBound>> = Rs[number] extends infer B
	? B extends Requirement.Bound<any, any, any, infer M, any>
		? ErrorTypeNamesOf<M>
		: never
	: never

/**
 * What `handle` may return, before an Effect: a chain, or `{ chain, reply }`.
 *
 * @since 0.1.0
 * @public
 */
export type Output<Reg extends AnyRegistry> =
	| SatisfiedChain<Reg>
	| { readonly chain: SatisfiedChain<Reg>; readonly reply: unknown }

/**
 * The chain in what `handle` returned.
 *
 * @since 0.1.0
 * @public
 */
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
 *
 * @since 0.1.0
 * @public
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

/**
 * The answer a bound requirement is checked against: its query's (`undefined` for a builder requirement).
 *
 * @since 0.1.0
 * @public
 */
export type CheckedAnswer<B> = B extends Requirement.Bound<any, any, any, any, infer A> ? A : never

/**
 * The answers the requirements `Rs` were checked against, keyed by each
 * requirement's name (the first argument of `Requirement.make`), each typed
 * by its query's answer.
 *
 * @since 0.1.0
 * @public
 */
export type AnswersOf<Rs extends ReadonlyArray<Requirement.AnyBound>> = {
	readonly [B in Rs[number] as B["requirement"]["name"]]: CheckedAnswer<B>
}

/**
 * The names `Rs` lists more than once (`never` when each is listed once).
 *
 * @since 0.1.0
 * @public
 */
export type RepeatedNames<Rs, Seen = never> = Rs extends readonly [infer H extends Requirement.AnyBound, ...infer T]
	? {} extends Record<H["requirement"]["name"], unknown>
		? RepeatedNames<T, Seen> // a name that is not one literal (`string`, a template) is checked at run time only
		: H["requirement"]["name"] extends Seen
			? H["requirement"]["name"] | RepeatedNames<T, Seen>
			: RepeatedNames<T, Seen | H["requirement"]["name"]>
	: never

/**
 * `unknown` when `requires` lists each requirement once; otherwise an object
 * type the list lacks, naming the repeated requirement, so the list does not
 * compile (`answers` would be ambiguous). Checked at run time as well.
 *
 * @since 0.1.0
 * @public
 */
export type NamedOnce<Rs> = [RepeatedNames<Rs>] extends [never]
	? unknown
	: { readonly "requires lists a requirement more than once": RepeatedNames<Rs> }

/**
 * What `handle` is given besides the input and the chain.
 *
 * @since 0.1.0
 * @public
 */
export interface HandleContext<
	Reg extends AnyRegistry,
	Q extends Reads<Reg>,
	Rs extends ReadonlyArray<Requirement.AnyBound> = readonly [],
> {
	/** The events `reads` declared, by key, as the command's context holds them. */
	readonly reads: MaterializedContext<Reg, Q>
	/**
	 * The answer each requirement `requires` lists was checked against, by the
	 * requirement's name, typed by its query's answer: the value its `holds`
	 * received, as of the command's context (`undefined` for a requirement
	 * made with the builder). A handler backlinks the fact a requirement saw
	 * instead of folding the events again:
	 * `backlinks: { device: answers.DeviceWasReceived.at(-1)! }`.
	 */
	readonly answers: AnswersOf<Rs>
}

/**
 * A command's definition. `In` is the input's fields, `Emits` the tags it may
 * append, `O` what `handle` returns (its chain, and its reply), `Rs` the requirements `requires`
 * lists, `Q` the reads, `RS` the reply schema and `R` the services `handle`
 * reads.
 *
 * @since 0.1.0
 * @public
 */
export interface Definition<
	Reg extends AnyRegistry,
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
	 * reach the others. The under-merge check (`laws/Replicas.ts`)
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
	 * (DR-69). The library calls `requires` when the command is defined, with
	 * stand-in inputs, to read the requirements' names (the Api's error
	 * documentation and `Verify`'s declared outcomes read them); so it must not
	 * branch on the input. A list that differs across the stand-ins
	 * (`input.urgent ? [A] : [B]`) is refused there, naming the command and
	 * both lists; a run whose list names other requirements, or names them in
	 * another order, dies with a defect naming the command. A
	 * requirement is listed at most once (a repeated one does not compile:
	 * `handle` gets each one's answer by its name, `{ answers }`).
	 */
	readonly requires?: (input: InputType<In>) => Rs & NamedOnce<Rs>
	/**
	 * Optional (default: none): events the handler reads besides its
	 * requirements', by key, as filters from the input; an
	 * event by its id is `Filter.tag(tag).only(id)`. They are read in the
	 * command's snapshot and pinned like a requirement's reads; `handle` gets
	 * them as `{ reads }`.
	 */
	readonly reads?: (input: InputType<In>) => Q
	/**
	 * Optional: the reads left out of the conflict check at append (unpinned),
	 * by `reads` key or requirement name, each with why: `{ reason }`, a
	 * non-empty string (`make` throws without one). An event they match
	 * landing after the snapshot does not fail the command. Only for facts a
	 * command cannot hold anyway (an app's version, a device's state); misused,
	 * it turns a requirement into a check-then-act race.
	 */
	readonly unpinned?: Readonly<Partial<Record<keyof Q | Rs[number]["requirement"]["name"], AdvisoryRead>>>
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
		// `add` takes only the tags `emits` lists, so a tag outside them is refused where it is written.
		chain: DraftEventChain<Reg, {}, {}, never, Emits>,
		context: HandleContext<Reg, Q, Rs>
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
	 * requirements, context, handler, append) when its reads changed before
	 * its append (the store's `ContextChanged`); every run reads a fresh
	 * context. A command whose every attempt conflicts fails with
	 * `AppendConflicted`.
	 */
	readonly retryOnConflict?: number
	/** Optional: how many requirements run at once, and the row budget of the context's memo. */
	readonly tuning?: CommandTuning
}

/**
 * `make` as a kit gives it, typed by the kit's registry. It builds today's
 * {@link CommandDefinition}, which the model, the Api, `Verify` and `Story` take.
 *
 * @since 0.1.0
 * @public
 */
export type Make<Reg extends AnyRegistry> = <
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
 *
 * @since 0.1.0
 * @public
 */
export const make = <Reg extends AnyRegistry>(
	registry: Reg,
	name: string,
	definition: Definition<Reg, InputFields, Tags<Reg>, unknown, ReadonlyArray<Requirement.AnyBound>, Reads<Reg>, S.Top | undefined, unknown>
): CommandDefinition<Reg> => {
	const { requires, reads, unpinned = {}, reply, retryOnConflict, tuning } = definition
	// The keys these were named before: refused, not ignored, so a spread or a cast one does not go unnoticed.
	for (const [before, now] of [["advisory", "unpinned"], ["limits", "tuning"]] as const)
		if (Object.hasOwn(definition, before))
			throw new Error(`Command "${name}": ${before} is now ${now}`)
	const listed = requires === undefined ? [] : requires(standIn as never)
	const names = namesOf(listed)
	const twice = names.filter((required, index) => names.indexOf(required) !== index)
	if (twice.length > 0)
		throw new Error(`Command "${name}": requires lists ${[...new Set(twice)].join(", ")} more than once`)
	/** `list`, refused when its names are not the ones read at definition. */
	const same = (list: ReadonlyArray<Requirement.AnyBound>, input: string, before: string) => {
		const now = namesOf(list)
		if (now.length !== names.length || now.some((required, index) => required !== names[index]))
			throw new Error(
				`Command "${name}": requires returned [${now.join(", ")}] for ${input}, not [${names.join(", ")}] ${before}; the list must be the same for every input`
			)
		return list
	}
	// Two more stand-ins, whose every property is `true`, then `undefined`: a list that branches on a field
	// (`input.urgent ? [A] : [B]`, `input.strict === true ? …`) differs across the three, and is refused here.
	// A list a stand-in throws on (or no `requires`) is not compared.
	for (const leaf of [true, undefined]) {
		let list = listed
		try {
			list = requires!(new Proxy({}, { get: () => leaf }) as never)
		} catch {
			// not compared
		}
		same(list, "a stand-in input", "as for another")
	}

	// The run's list, read once per run (by the first requirement's map) and
	// checked against the one read at definition.
	const runList = new WeakMap<object, ReadonlyArray<Requirement.AnyBound>>()
	const listFor = (input: unknown): ReadonlyArray<Requirement.AnyBound> => {
		const key = typeof input === "object" && input !== null ? input : undefined
		const cached = key === undefined ? undefined : runList.get(key)
		if (cached !== undefined) return cached
		const list = same(requires!(input as never), "this input", "as when it was defined")
		if (key !== undefined) runList.set(key, list)
		return list
	}
	const advised = unpinned as Readonly<Record<string, AdvisoryRead | undefined>>
	// The type requires a reason; a cast entry without one is refused here.
	for (const [key, why] of Object.entries(advised))
		if (why !== undefined && !(typeof why === "object" && why !== null && typeof why.reason === "string" && why.reason.trim() !== ""))
			throw new Error(`Command "${name}": unpinned.${key} needs a reason`)
	// Each requirement under its name, in the order `requires` lists them.
	const requirements: Record<string, AnyBoundRequirement> = {}
	for (const [index, bound] of listed.entries()) {
		const required = bound.requirement.name
		const why = advised[required]
		requirements[required] = {
			description: bound.requirement,
			map: (input: unknown) => listFor(input)[index]!.params,
			...(why === undefined ? {} : { advisory: why }),
		}
	}
	// The `reads` keys declared advisory (a requirement's name is not one).
	const readAdvisory: Record<string, AdvisoryRead> = {}
	for (const [key, why] of Object.entries(advised))
		if (why !== undefined && !names.includes(key)) readAdvisory[key] = why

	// The pipeline (`CommandBuilder.ts`) runs it with its types erased; `Make`
	// states them. What it reads is recorded for `Footprint.of` (QL05).
	const declaredReads: DeclaredReads = {
		reads: reads !== undefined,
		requirements: listed.map((bound) => ({
			requirement: bound.requirement,
			advisory: advised[bound.requirement.name] !== undefined,
		})),
	}
	return declare(buildCommand(registry, {
		name,
		metadata: { offline: definition.offline },
		inputSchema: S.Struct(definition.input).annotate({ description: definition.description }) as never,
		emits: definition.emits,
		requirements,
		reads: (input) => (reads === undefined ? {} : reads(input as never)),
		readAdvisory,
		replySchema: reply,
		handler: ({ payload, reads: streams, answers }, chain) => {
			const made = definition.handle(payload as never, chain, { reads: streams as never, answers: answers as never })
			const output = (Effect.isEffect(made) ? made : Effect.succeed(made)) as Effect.Effect<unknown>
			return Effect.map(output, (out) =>
				reply === undefined
					? { chain: out as SatisfiedChain<Reg>, reply: undefined }
					: (out as { readonly chain: SatisfiedChain<Reg>; readonly reply: unknown })
			)
		},
		...(retryOnConflict === undefined ? {} : { retryOnConflict }),
		...(tuning === undefined ? {} : { tuning }),
	}), declaredReads)
}

// ============================================================================
// Command.record: a command derived from a fact (AE06, DR-67)
// ============================================================================

type EventOf<Reg extends AnyRegistry, Tag extends Tags<Reg>> = Reg["events"][Tag]

type BacklinksOf<Reg extends AnyRegistry, Tag extends Tags<Reg>> = EventOf<Reg, Tag>["backlinks"]

/** The payload's fields as a writer gives them (the current revision's). */
type PayloadFieldsOf<Reg extends AnyRegistry, Tag extends Tags<Reg>> =
	WritePayloadSchema<EventOf<Reg, Tag>> extends S.Struct<infer F extends InputFields> ? F : {}

/** The tags a backlink definition may point at: one tag, a union's members, or an optional one's. */
type TargetsOf<B> = B extends OptionalBacklink<infer T>
	? T
	: B extends ReadonlyArray<infer T extends string>
		? T
		: B & string

/** An id field of a backlink: an id of a stored event of any of its tags (`Id.existing`). */
type IdField<T extends string> = S.Codec<DistributedEventId<T>, string, EventStoreReader>

/**
 * The input fields of the command derived from `Tag`: its payload fields and
 * its backlinks, flat. A required backlink is an `Id.existing` of its tag, a
 * union backlink takes an id of any member tag, an optional backlink is an
 * optional field. An actor backlink is not an input: the pipeline fills it
 * from the running actor. (`Registry.define` refuses a tag whose payload field
 * and backlink share a name, so the record is unambiguous.)
 *
 * @since 0.1.0
 * @public
 */
export type RecordFields<Reg extends AnyRegistry, Tag extends Tags<Reg>> = PayloadFieldsOf<Reg, Tag> & {
	readonly [K in Exclude<WriteRequiredBacklinkKeys<BacklinksOf<Reg, Tag>>, ActorKeysOf<EventOf<Reg, Tag>>> &
		string]: IdField<TargetsOf<BacklinksOf<Reg, Tag>[K]>>
} & {
	readonly [K in Exclude<WriteOptionalBacklinkKeys<BacklinksOf<Reg, Tag>>, ActorKeysOf<EventOf<Reg, Tag>>> &
		string]: S.optionalKey<
		IdField<TargetsOf<BacklinksOf<Reg, Tag>[K]>>
	>
}

/**
 * `Command.record`'s options.
 *
 * @since 0.1.0
 * @public
 */
export interface RecordOptions<
	Reg extends AnyRegistry,
	Tag extends Tags<Reg>,
	Rs extends ReadonlyArray<Requirement.AnyBound>,
> {
	/** Required, as for any command: may it be decided on a replica that cannot reach the others? */
	readonly offline: boolean
	/**
	 * Optional (default: "Records " and the event's description, or "Records
	 * a <tag in words>." when the event has none): one sentence; the OpenAPI
	 * operation's and the MCP tool's description.
	 */
	readonly description?: string
	/**
	 * Optional (default: none): requirements over the command's own input, as
	 * `Command.make`'s `requires` (the same list for every input). The first
	 * step of upgrading a record when a rule appears; its name, route, tool and
	 * input stay.
	 */
	readonly requires?: (input: InputType<RecordFields<Reg, Tag>>) => Rs & NamedOnce<Rs>
}

/**
 * `record` as a kit gives it, typed by the kit's registry: the command
 * derived from a fact, named by its tag, appending that one event.
 *
 * @since 0.1.0
 * @public
 */
export type RecordCommand<Reg extends AnyRegistry> = <
	const Tag extends EmittableTag<Reg> & Tags<Reg>,
	const Rs extends ReadonlyArray<Requirement.AnyBound> = readonly [],
>(
	tag: Tag,
	options: RecordOptions<Reg, Tag, Rs>
) => CommandDefinition<
	Reg,
	S.Struct<RecordFields<Reg, Tag>>,
	{ readonly [K in Uncapitalize<Tag>]: Tag },
	undefined,
	never,
	Tag,
	Tag,
	ErrorsOfRequires<Rs>
>

/** The tag in camel case: the name of the event a record appends. */
const camel = (tag: string): string => tag.charAt(0).toLowerCase() + tag.slice(1)

/**
 * A record's default description: "Records " and the event's description,
 * or "Records a <tag in words>." when the event has none (`Registry.define`
 * defaults an event's description to its tag).
 *
 * @since 0.1.0
 * @public
 */
export const recordDescription = (tag: string, eventDescription: string | undefined): string => {
	if (eventDescription === undefined || eventDescription === "" || eventDescription === tag) {
		const words = tag.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase()
		return `Records ${/^[aeiou]/.test(words) ? "an" : "a"} ${words}.`
	}
	const sentence = eventDescription.replace(/\.$/, "")
	const lowered = /^[A-Z](?![A-Z])/.test(sentence) ? sentence.charAt(0).toLowerCase() + sentence.slice(1) : sentence
	return `Records ${lowered}.`
}

/**
 * The command derived from the fact `tag` (a kit's `Command.record` passes
 * its registry): named by the tag, its input the event's payload fields and
 * backlinks (but its actor backlinks, which the pipeline fills), appending that
 * one event under the tag in camel case.
 *
 * @since 0.1.0
 * @public
 */
export const record = <Reg extends AnyRegistry>(
	registry: Reg,
	tag: string,
	options: RecordOptions<Reg, Tags<Reg>, ReadonlyArray<Requirement.AnyBound>>
): CommandDefinition<Reg> => {
	const event = registry.events[tag]
	if (event === undefined) throw new Error(`Command.record: "${tag}" is not a tag of the registry`)
	// The writer's payload: `$`-prefixed members are the library's (an occurrence tag's `$nonce`).
	const payload = (event.currentPayload ?? event.payload) as unknown as S.Struct<InputFields>
	const payloadFields = Object.fromEntries(
		Object.entries(payload.fields).filter(([key]) => !key.startsWith("$"))
	) as InputFields
	// An actor backlink is filled by the pipeline, not given.
	const actorKeys = new Set(actorPrincipalsOf(registry, tag).map(([key]) => key))
	const backlinks = Object.keys(event.backlinks).filter((key) => !actorKeys.has(key))
	const clash = backlinks.filter((key) => Object.hasOwn(payloadFields, key))
	if (clash.length > 0)
		throw new Error(`Command.record: "${tag}" has a payload field and a backlink both named ${clash.join(", ")}`)
	const idFields: Record<string, S.Top> = {}
	for (const key of backlinks) {
		const definition = event.backlinks[key]
		const id = existingIdOf(backlinkTargets(definition))
		idFields[key] = isWriteOptionalBacklink(definition) ? S.optionalKey(id) : id
	}
	const name = camel(tag)
	return make(registry, tag, {
		description: options.description ?? recordDescription(tag, event.description),
		offline: options.offline,
		input: { ...payloadFields, ...idFields },
		...(options.requires === undefined ? {} : { requires: options.requires as never }),
		emits: [tag],
		// The definition's types are erased here; `RecordCommand` states them.
		handle: ((input: unknown, chain: DraftEventChain<Reg, {}, {}>) => {
			const given = input as Readonly<Record<string, unknown>>
			return chain.add(name, {
				tag,
				// A field the input leaves out (an optional one) stays out.
				payload: Object.fromEntries(
					Object.keys(payloadFields).filter((key) => Object.hasOwn(given, key)).map((key) => [key, given[key]])
				),
				backlinks: Object.fromEntries(
					backlinks.filter((key) => given[key] !== undefined).map((key) => [key, given[key]])
				),
			} as never)
		}) as never,
	})
}
