/**
 * `Registry.define`: a model's events as one literal grouped by domain
 * (`docs/architecture/api-ergonomics.md` §2.3, DR-65, DR-66).
 *
 * Re-exported by the `Registry` namespace: `Registry.define({ … })`,
 * `Registry.optional("Tag")`.
 */
import { Data, Schema as S } from "effect"

import {
	addBacklinkTo,
	EventRegistry,
	isOptionalBacklink,
	isRequiredFromNow,
	optionalBacklink,
	personalUnderContent,
	sealRegistry,
} from "./EventRegistry.js"

import type { AgreeOption } from "./PathAgreement.js"
import type {
	AddBacklinkOptions,
	Authoring,
	AuthoringOption,
	DeprecateOptions,
	IdentityMode,
	OptionalBacklink,
	PrincipalKind,
	RegistryEvents,
	RevisedEvents,
	RevisePayloadOptions,
	SchemaNoContext,
	WithBacklink,
	WithDeprecation,
} from "./EventRegistry.js"

/**
 * What makes two recordings of a tag one fact: its identity mode (`docs/spec/event-id.md` §5).
 *
 * @since 0.1.0
 * @public
 */
export type OneFactPer = "content" | "content-per-run" | "occurrence" | ReadonlyArray<string>

/**
 * A backlink as `define` takes it: one tag, a union's tags, or `optional(…)` of either.
 *
 * @since 0.1.0
 * @public
 */
export type BacklinkDefinition = string | ReadonlyArray<string> | OptionalBacklink<string>

/**
 * One event, as written inside its domain: `payload` and `oneFactPer` are required, the rest optional.
 *
 * ```ts
 * import { Schema as S } from "effect"
 * import { Registry } from "causalog"
 *
 * export const lending = Registry.define({
 *   Catalog: { BookAdded: { payload: { title: S.String, isbn: S.String }, oneFactPer: ["isbn"] } },
 *   Lending: {
 *     BookLoaned: {
 *       payload: { day: S.String },
 *       backlinks: { book: "BookAdded" },
 *       oneFactPer: ["book", "day"],
 *       description: "a book's loan",
 *     },
 *   },
 * })
 * ```
 *
 * @since 0.1.0
 * @public
 */
export interface EventDefinition {
	/**
	 * The event's fields, as plain `Schema` fields (`{ title: S.String }`; `{}` for none); `define` makes the
	 * struct. A field and a backlink may not share a name.
	 */
	readonly payload: { readonly [field: string]: SchemaNoContext }
	/**
	 * What makes two recordings one fact (the event id spec's identity mode). The general form is a key: the
	 * payload fields and backlinks whose values make the fact (`["isbn"]`, `["book", "member", "day"]`). The
	 * other forms:
	 *
	 * - `"occurrence"`: never one fact; each recording is its own event.
	 * - `"content"`: the whole content; only with an `actor`.
	 * - `"content-per-run"`: as `"content"`, for a tag with a personal field; only with an `actor`.
	 */
	readonly oneFactPer: OneFactPer
	/**
	 * The events this one depends on, by name (default: none, a root event). The general form is
	 * `Registry.optional([...tags])`; the short forms are one tag (`"BookAdded"`, required) and a list of tags (a
	 * required union, `["BookAdded", "MagazineAdded"]`). A backlink to a tag no domain defines does not compile;
	 * a cycle is refused when `define` runs.
	 */
	readonly backlinks?: { readonly [key: string]: BacklinkDefinition }
	/**
	 * The backlinks that name who did it, filled by the command pipeline from the running actor's principal
	 * (default: none). The general form names each key's principal kind,
	 * `{ openedBy: "account", onBehalfOf: "person" }`; a list of keys (`["openedBy"]`) fills each from the
	 * actor's `account`. At most one key per principal kind; each must be one of `backlinks`.
	 */
	readonly actor?: ActorDefinition
	/**
	 * Who may author the tag (default `"hub"`: only the hub writes it, and a device's submission holding one is
	 * refused with `AuthoringClassRefused`). `"device"`: a device may submit it to the hub. The general form,
	 * `{ device: { relation, at } }`, is a `"device"` tag whose events the hub admits only when the write
	 * relation named `relation` (a key of `Admission.make`'s `relations`) holds for the author at the event its
	 * backlink `at` points to, as of the device's last acknowledged sync (otherwise quarantined).
	 */
	readonly authoring?: AuthoringOption
	/**
	 * A lower-case noun phrase with no full stop (`"a book's addition to the catalogue"`; default: the tag).
	 * `Command.record` builds its command's sentence from it ("Records a book's addition to the catalogue."),
	 * and the Api's documents show it.
	 */
	readonly description?: string
}

/**
 * An event's actor backlinks as `define` takes them: keys (each filled from the `account`), or keys by principal kind.
 *
 * @since 0.1.0
 * @public
 */
export type ActorDefinition = ReadonlyArray<string> | { readonly [key: string]: PrincipalKind }

/** The actor backlink keys an event definition declares. */
export type ActorKeysOf<Def> = Def extends { readonly actor: infer A }
	? A extends ReadonlyArray<infer K extends string>
		? K
		: keyof A & string
	: never

/**
 * The literal `define` takes: domains, each a record of events by tag.
 *
 * @since 0.1.0
 * @public
 */
export type DomainsDefinition = { readonly [domain: string]: { readonly [tag: string]: EventDefinition } }

/** Every tag of every domain. */
type TagsOf<D> = { [Dom in keyof D]: keyof D[Dom] & string }[keyof D]

/** The tags of every domain but `Dom`. */
type TagsOutside<D, Dom extends keyof D> = { [Other in Exclude<keyof D, Dom>]: keyof D[Other] & string }[Exclude<
	keyof D,
	Dom
>]

type BacklinksOf<Def> = Def extends { readonly backlinks: infer B } ? B : {}
type PayloadOf<Def> = Def extends { readonly payload: infer P } ? P : {}

/**
 * What `define` checks in the type, per event:
 * - a tag is defined in one domain only;
 * - a backlink names a tag of some domain;
 * - an `actor` entry names one of the event's own backlinks (and, by kind, a principal kind);
 * - a `oneFactPer` key names one of the event's own payload fields or backlinks;
 * - `"content"` and `"content-per-run"` need an `actor`.
 */
type Checked<D> = {
	readonly [Dom in keyof D]: {
		readonly [Tag in keyof D[Dom]]: Tag extends TagsOutside<D, Dom>
			? { readonly "is also defined in another domain": Tag }
			: {
					readonly backlinks?: {
						readonly [key: string]: TagsOf<D> | ReadonlyArray<TagsOf<D>> | OptionalBacklink<TagsOf<D>>
					}
					readonly actor?:
						| ReadonlyArray<keyof BacklinksOf<D[Dom][Tag]> & string>
						| ActorRecordChecked<D[Dom][Tag]>
					readonly oneFactPer:
						| "occurrence"
						| ([ActorKeysOf<D[Dom][Tag]>] extends [never] ? never : "content" | "content-per-run")
						| ReadonlyArray<(keyof PayloadOf<D[Dom][Tag]> | keyof BacklinksOf<D[Dom][Tag]>) & string>
				}
	}
}

/** The record form of `actor`, checked: each key one of the event's backlinks, each value a principal kind. */
type ActorRecordChecked<Def> = Def extends { readonly actor: infer A }
	? A extends ReadonlyArray<unknown>
		? never
		: { readonly [K in keyof A]: K extends keyof BacklinksOf<Def> ? PrincipalKind : never }
	: never

type UnionToIntersection<U> = (U extends unknown ? (u: U) => void : never) extends (i: infer I) => void ? I : never

/** Backlinks as today's registry types them: a union's readonly tuple becomes an array. */
type Backlinks<B> = {
	-readonly [K in keyof B]: B[K] extends OptionalBacklink<string>
		? B[K]
		: B[K] extends ReadonlyArray<infer Tag>
			? Array<Tag>
			: B[K]
}

type AllEvents<D> = UnionToIntersection<D[keyof D]>

/**
 * The write relation a definition's `authoring: { device: { relation, at } }` declares, with its literals (type
 * only: `define` builds it at run time from the same option); `never` for any other authoring.
 */
type WriteRelationOf<Def> = Def extends {
	readonly authoring: { readonly device: { readonly relation: infer R extends string; readonly at: infer K extends string } }
}
	? { readonly relation: R; readonly at: K }
	: never

/**
 * The domains flattened to the registry type: one mapped type, not an intersection per `.add`.
 *
 * @since 0.1.0
 * @public
 */
export type EventsOf<D extends DomainsDefinition> = {
	[Tag in keyof AllEvents<D> & string]: AllEvents<D>[Tag] extends infer Def extends EventDefinition
		? {
				tag: Tag
				payload: S.Struct<Def["payload"]>
				currentPayload: S.Struct<Def["payload"]>
				backlinks: Backlinks<BacklinksOf<Def>>
				description: string
				domain: { [Dom in keyof D]: Tag extends keyof D[Dom] ? Dom : never }[keyof D] & string
				revision: number
				identity: IdentityMode
				actorBacklinks: ReadonlyArray<ActorKeysOf<Def>>
				actorPrincipals: Readonly<Record<string, PrincipalKind>>
				authoring: Authoring
				writeRelation?: WriteRelationOf<Def>
			}
		: never
}

/** One tag of `Events`, or a union's tags: a backlink's target as `define` writes it. */
type TargetOf<Events> = (keyof Events & string) | readonly (keyof Events & string)[]

type IsUnion<T, U = T> = T extends unknown ? ([U] extends [T] ? false : true) : never

/**
 * What `requiredFrom` beside `migrate` is typed as, so passing `"now"` there reads as the reason it is refused (a
 * backlink old events lack has nothing to migrate). No value is accepted at run time.
 */
type FromNowTakesNoMigrate = "a backlink required from now takes no migrate: old events lack it"

/** `addBacklink` adds one backlink a call: a literal with two keys does not compile. */
type OneBacklink<Key extends string> = true extends IsUnion<Key> ? { readonly "addBacklink adds one backlink a call": never } : unknown

/**
 * The options of `revisePayload`: the new payload as plain `Schema` fields, as `define` takes them, and `upcast`,
 * which turns a stored payload of the previous revision into the new shape.
 */
export interface RevisePayloadDefinition<
	Events extends RegistryEvents,
	Tag extends keyof Events & string,
	Fields extends { readonly [field: string]: SchemaNoContext },
> {
	/** The event's fields after the revision (`{ title: S.String, pages: S.Number }`); `revisePayload` makes the struct. */
	readonly payload: Fields
	readonly upcast: RevisePayloadOptions<Events, Tag, S.Struct<Fields>>["upcast"]
}

/**
 * A registry made by {@link define}: a sealed registry (stores, chains,
 * filters and the kit take it as they take any), with its evolution as
 * methods. Each returns a new registry; the one it is called on is unchanged.
 * They take `define`'s shapes: a payload as plain fields, a backlink as
 * `{ key: target }`, `Registry.optional(…)` making it optional.
 *
 * @since 0.1.0
 * @public
 */
export interface DefinedRegistry<Events extends RegistryEvents> {
	readonly events: Events
	/**
	 * A new payload revision of `tag`, its fields written as `define` writes them; stored events decode through
	 * `upcast`. A schema in place of the fields (`S.Struct({ … })`) is refused, with {@link RegistryInvalid}.
	 *
	 * ```ts
	 * import { Schema as S } from "effect"
	 * import { library } from "./library.js"
	 *
	 * export const revised = library.revisePayload("BookAdded", {
	 *   payload: { title: S.String, isbn: S.String, pages: S.Number },
	 *   upcast: (old) => ({ ...old, pages: 0 }),
	 * })
	 * ```
	 */
	revisePayload<Tag extends keyof Events & string, Fields extends { readonly [field: string]: SchemaNoContext }>(
		tag: Tag,
		options: RevisePayloadDefinition<Events, Tag, Fields>
	): DefinedRegistry<RevisedEvents<Events, Tag, S.Struct<Fields>>>
	/**
	 * A backlink required of events written from now on and absent on old ones
	 * (`{ requiredFrom: "now" }`, `docs/architecture/required-backlinks.md`): the
	 * tag's revision goes up by one and the key is required from it. No
	 * `migrate`; writers must supply the key, readers find it optional. An
	 * optional target does not compile here.
	 *
	 * ```ts
	 * import { library } from "./library.js"
	 *
	 * // Returns recorded from now on name the member who returned the book; older ones do not.
	 * export const revised = library.addBacklink("BookReturned", { member: "MemberRegistered" }, { requiredFrom: "now" })
	 * ```
	 */
	addBacklink<Tag extends keyof Events & string, Key extends string, const Target extends TargetOf<Events>>(
		tag: Tag,
		backlink: { readonly [K in Key]: Target } & OneBacklink<Key>,
		options: { readonly requiredFrom: "now"; readonly migrate?: never }
	): DefinedRegistry<WithBacklink<Events, Tag, Key, Target, "from-now">>
	/**
	 * An optional backlink added to `tag` (`Registry.optional(…)`); stored
	 * events get it from `migrate` at read time, which answers an `Option`
	 * (`none` leaves it absent).
	 *
	 * ```ts
	 * import { Effect, Option } from "effect"
	 * import { Registry } from "causalog"
	 * import { library } from "./library.js"
	 *
	 * // A book may name the member who donated it; the books already added name none.
	 * export const revised = library.addBacklink(
	 *   "BookAdded",
	 *   { donor: Registry.optional("MemberRegistered") },
	 *   { migrate: () => Effect.succeed(Option.none()) }
	 * )
	 * ```
	 */
	addBacklink<Tag extends keyof Events & string, Key extends string, const Target extends keyof Events & string>(
		tag: Tag,
		backlink: { readonly [K in Key]: OptionalBacklink<Target> } & OneBacklink<Key>,
		options: {
			readonly migrate: AddBacklinkOptions<Events, Tag, Key, Target, false>["migrate"]
			readonly requiredFrom?: FromNowTakesNoMigrate
		}
	): DefinedRegistry<WithBacklink<Events, Tag, Key, Target, false>>
	/**
	 * A backlink added to `tag`, required; stored events get it from `migrate`
	 * at read time, which answers the id. A target that already traces back to
	 * `tag` is refused, naming the cycle.
	 *
	 * ```ts
	 * import { Effect } from "effect"
	 * import type { Registry } from "causalog"
	 * import { library } from "./library.js"
	 *
	 * // Each loan's book, as the application kept it beside the store.
	 * declare const bookOfLoan: ReadonlyMap<string, Registry.IdOf<typeof library, "BookAdded">>
	 *
	 * // Every return names its book; a stored return gets it from its loan.
	 * export const revised = library.addBacklink(
	 *   "BookReturned",
	 *   { book: "BookAdded" },
	 *   { migrate: (event) => Effect.fromNullishOr(bookOfLoan.get(event.backlinks.loan)) }
	 * )
	 * ```
	 */
	addBacklink<Tag extends keyof Events & string, Key extends string, const Target extends TargetOf<Events>>(
		tag: Tag,
		backlink: { readonly [K in Key]: Target } & OneBacklink<Key>,
		options: {
			readonly migrate: AddBacklinkOptions<Events, Tag, Key, Target, true>["migrate"]
			readonly requiredFrom?: FromNowTakesNoMigrate
		}
	): DefinedRegistry<WithBacklink<Events, Tag, Key, Target, true>>
	/** Path agreements on `tag`, checked on append (`EventRegistry.agree`). */
	agree<Tag extends keyof Events & string>(
		tag: Tag,
		agree: AgreeOption<Events, Tag>
	): DefinedRegistry<Events>
	/** Retires `tag`: no longer emitted, still read (`EventRegistry.deprecate`). */
	deprecate<Tag extends keyof Events & string, const SupersededBy extends keyof Events & string = never>(
		tag: Tag,
		options: DeprecateOptions<SupersededBy>
	): DefinedRegistry<WithDeprecation<Events, Tag, SupersededBy>>
}

/**
 * An optional backlink: `backlinks: { donor: Registry.optional("MemberRegistered") }`.
 * A list of tags makes it an optional union.
 *
 * **Example** (Letting a book name its donor, or not)
 *
 * ```ts
 * import { Schema as S } from "effect"
 * import { Registry } from "causalog"
 *
 * const catalog = Registry.define({
 *   Catalog: {
 *     MemberRegistered: { payload: { name: S.String }, oneFactPer: ["name"] },
 *     BookAdded: {
 *       payload: { title: S.String, isbn: S.String },
 *       backlinks: { donor: Registry.optional("MemberRegistered") },
 *       oneFactPer: ["isbn"],
 *     },
 *   },
 * })
 *
 * console.log(Registry.describe(catalog)["BookAdded"]?.backlinks["donor"]?.required) // false
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const optional: <const T extends string>(target: T | ReadonlyArray<T>) => OptionalBacklink<T> =
	optionalBacklink

/**
 * One problem `Registry.define` found: the tag it is about, and what is wrong, in words.
 *
 * @since 0.1.0
 * @public
 */
export interface RegistryProblem {
	readonly tag: string
	readonly message: string
}

/**
 * `Registry.define` refused the definition: every problem it found, in the
 * order checked, each naming its tag. The checks the type makes are repeated
 * when it runs, so a definition cast past the type is refused here.
 *
 * @since 0.1.0
 * @public
 */
export class RegistryInvalid extends Data.TaggedError("RegistryInvalid")<{
	readonly problems: ReadonlyArray<RegistryProblem>
}> {
	override get message(): string {
		return `Registry.define: ${this.problems.map((problem) => problem.message).join("; ")}`
	}
}

/** `run()`, with a plain `Error` it throws (a check of `EventRegistry.add`) refused as {@link RegistryInvalid} about `tag()`. */
const refusing = <A>(tag: () => string, run: () => A): A => {
	try {
		return run()
	} catch (error) {
		if (error instanceof RegistryInvalid || !(error instanceof Error)) throw error
		throw new RegistryInvalid({ problems: [{ tag: tag(), message: error.message.replace(/^Registry\.define: /, "") }] })
	}
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the run-time registry is untyped; `define`'s signature types it
type AnyRegistry = EventRegistry<any>

/**
 * Seals `registry` and gives the result its evolution methods. A tag still appended (not deprecated) whose
 * current payload has a personal field under plain `"content"` is refused, here as after each revision.
 */
const defined = <Events extends RegistryEvents>(registry: AnyRegistry): DefinedRegistry<Events> => {
	const refusals = Object.values(registry.events as RegistryEvents).flatMap((definition) => {
		if (definition.deprecation !== undefined) return []
		const refusal = personalUnderContent(
			definition.tag,
			definition.currentPayload ?? definition.payload,
			definition.identity ?? "content"
		)
		return refusal === undefined ? [] : [{ tag: definition.tag, message: refusal }]
	})
	if (refusals.length > 0) throw new RegistryInvalid({ problems: refusals })
	const sealed = sealRegistry(registry)
	const result: DefinedRegistry<RegistryEvents> = {
		events: sealed.events,
		revisePayload: (tag, options) => defined(registry.revisePayload(tag, revisionOf(tag, options) as never)),
		addBacklink: ((tag: string, backlink: unknown, options: unknown) =>
			defined(addBacklinkTo(registry, tag, backlinkOf(tag, backlink, options) as never, "acyclic"))) as never,
		agree: (tag, agree) => defined(registry.agree(tag, agree as never)),
		deprecate: (tag, options) => defined(registry.deprecate(tag, options)),
	}
	return Object.freeze(result) as unknown as DefinedRegistry<Events>
}

const refuse = (tag: string, message: string): never => {
	throw new RegistryInvalid({ problems: [{ tag, message }] })
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
	typeof value === "object" && value !== null && !Array.isArray(value)

/** `revisePayload`'s options as the builder takes them: the fields made a struct, a schema in their place refused. */
const revisionOf = (tag: string, options: unknown) => {
	const payload = isRecord(options) ? options["payload"] : undefined
	if (!isRecord(options) || !isRecord(payload) || S.isSchema(payload))
		return refuse(
			tag,
			`revisePayload("${tag}"): payload takes plain fields, as define does ({ title: S.String }), not a schema such as S.Struct({ … })`
		)
	return { payload: S.Struct(payload as { readonly [field: string]: SchemaNoContext }), upcast: options["upcast"] }
}

/** A backlink's target as `define` writes it: one tag, a union's tags, or `optional(…)` of either. */
const isTarget = (value: unknown): boolean =>
	typeof value === "string" ||
	(Array.isArray(value) && value.length > 0 && value.every((tag) => typeof tag === "string")) ||
	(isOptionalBacklink(value) && !isRequiredFromNow(value))

/**
 * `addBacklink`'s backlink and options as the builder takes them (`{ key, target, required, migrate }`): one key,
 * as `define` writes it, and either `{ requiredFrom: "now" }` (a required target) or `{ migrate }`.
 */
const backlinkOf = (tag: string, backlink: unknown, options: unknown) => {
	const shape = `addBacklink("${tag}", { key: "Target" }, { requiredFrom: "now" } or { migrate })`
	const keys = isRecord(backlink) && !isOptionalBacklink(backlink) ? Object.keys(backlink) : []
	if (keys.length !== 1)
		return refuse(
			tag,
			`${shape} adds one backlink, written as define writes it; got ${
				keys.length === 0 ? "no backlink" : `${keys.length} keys (${keys.join(", ")})`
			}`
		)
	const key = keys[0]!
	const target = (backlink as Readonly<Record<string, unknown>>)[key]
	if (!isTarget(target))
		return refuse(tag, `${shape}: "${tag}".${key} names no target (a tag, a list of tags, or Registry.optional(…))`)
	const optional = isOptionalBacklink(target)
	const tags = optional ? target.target : target
	if (isRecord(options) && options["requiredFrom"] === "now") {
		if (options["migrate"] !== undefined)
			return refuse(tag, `${shape}: "${tag}".${key} is required from now, so old events lack it; it takes no migrate`)
		if (optional)
			return refuse(tag, `${shape}: "${tag}".${key} is required from now, so its target cannot be optional`)
		return { key, target: tags, required: "from-now" }
	}
	if (isRecord(options) && options["requiredFrom"] === undefined && typeof options["migrate"] === "function")
		return { key, target: tags, required: !optional, migrate: options["migrate"] }
	return refuse(
		tag,
		`${shape}: "${tag}".${key} takes { requiredFrom: "now" } (old events lack it) or { migrate } (old events get it)`
	)
}

const identityOf = (oneFactPer: OneFactPer): IdentityMode =>
	typeof oneFactPer === "string" ? oneFactPer : { key: [...oneFactPer] }

/** `define`'s `actor` as `EventRegistry.add` takes it: the keys, and the principal kind of each. */
const actorOptions = (
	actor: ActorDefinition | undefined
): { actorBacklinks: never; actorPrincipals?: never } =>
	actor === undefined
		? ({ actorBacklinks: [] } as never)
		: Array.isArray(actor)
			? ({ actorBacklinks: [...actor] } as never)
			: ({ actorBacklinks: Object.keys(actor), actorPrincipals: { ...actor } } as never)

const copyBacklink = (link: BacklinkDefinition): BacklinkDefinition =>
	typeof link === "string" || !Array.isArray(link) ? link : [...(link as ReadonlyArray<string>)]

/**
 * A model's events, as one literal grouped by domain (DR-65).
 *
 * **Example** (Defining a catalogue and its loans)
 *
 * ```ts
 * import { Schema as S } from "effect"
 * import { Registry } from "causalog"
 *
 * export const events = Registry.define({
 *   Catalog: {
 *     BookAdded: { payload: { title: S.String, isbn: S.String }, oneFactPer: ["isbn"] },
 *   },
 *   Lending: {
 *     // A loan backlinks its book: the book is its parent in the DAG.
 *     BookLoaned: { payload: { day: S.String }, backlinks: { book: "BookAdded" }, oneFactPer: ["book", "day"] },
 *   },
 * })
 *
 * console.log(Object.keys(events.events)) // [ 'BookAdded', 'BookLoaned' ]
 * ```
 *
 * Per event, `payload` and `oneFactPer` are required; `backlinks`, `actor`,
 * `authoring` and `description` are optional ({@link EventDefinition}). The type refuses
 * a tag defined in two domains, a backlink to a tag no domain defines, an
 * `actor` that is not one of the event's backlinks, a `oneFactPer` key that
 * is neither a payload field nor a backlink of the event, and `"content"` (or
 * `"content-per-run"`) without an `actor`.
 *
 * When it runs, it repeats the type's checks (a definition may be cast past
 * it) and throws one {@link RegistryInvalid} listing every problem found, each
 * naming its tag. It refuses besides a backlink cycle, naming it, a tag
 * whose payload field and backlink share a name (DR-67), a reserved payload
 * member, a personal field in `oneFactPer`'s key, a personal field under
 * `"content"` (the type cannot see personal fields), and two actor backlinks
 * filled from the same principal kind.
 *
 * The result is the registry every store, chain, filter and kit takes; its
 * evolution (`revisePayload`, `addBacklink`, `deprecate`) and path agreements
 * (`agree`) are methods on it ({@link DefinedRegistry}), each returning a new
 * registry.
 *
 * @since 0.1.0
 * @public
 */
export const define = <const D extends DomainsDefinition>(domains: D & Checked<D>): DefinedRegistry<EventsOf<D>> => {
	const all = new Map<string, EventDefinition & { readonly domain: string }>()
	const problems: Array<RegistryProblem> = []
	for (const [domain, events] of Object.entries(domains as DomainsDefinition))
		for (const [tag, definition] of Object.entries(events)) {
			const earlier = all.get(tag)
			if (earlier !== undefined) {
				problems.push({ tag, message: `"${tag}" is defined in "${earlier.domain}" and in "${domain}"` })
				continue
			}
			all.set(tag, { ...definition, domain })
		}
	for (const [tag, definition] of all) problems.push(...problemsOf(tag, definition, all))
	if (problems.length > 0) throw new RegistryInvalid({ problems })
	// The events are added parents first; a cycle has no such order.
	let registry: AnyRegistry = new EventRegistry()
	const state = new Map<string, "adding" | "added">()
	const add = (tag: string, path: ReadonlyArray<string>): void => {
		if (state.get(tag) === "added") return
		if (state.get(tag) === "adding") {
			const cycle = [...path.slice(path.indexOf(tag)), tag]
			throw new RegistryInvalid({ problems: [{ tag, message: `backlink cycle ${cycle.join(" → ")}` }] })
		}
		const definition = all.get(tag)!
		state.set(tag, "adding")
		const backlinks = Object.entries(definition.backlinks ?? {})
		for (const target of backlinks.flatMap(([, link]) => targetsOf(link))) add(target, [...path, tag])
		registry = refusing(
			() => tag,
			() =>
				registry.add(tag, {
					domain: definition.domain,
					description: definition.description ?? tag,
					payload: S.Struct(definition.payload),
					backlinks: Object.fromEntries(backlinks.map(([key, link]) => [key, copyBacklink(link)])) as never,
					identity: identityOf(definition.oneFactPer),
					...actorOptions(definition.actor),
					...(definition.authoring === undefined ? {} : { authoring: definition.authoring }),
				})
		)
		state.set(tag, "added")
	}
	for (const tag of all.keys()) add(tag, [])
	return defined(registry)
}

/** The tags a backlink definition names. */
const targetsOf = (link: BacklinkDefinition): ReadonlyArray<string> =>
	typeof link === "string"
		? [link]
		: Array.isArray(link)
			? (link as ReadonlyArray<string>)
			: [...[(link as OptionalBacklink<string>).target].flat()]

/** The actor keys `actor` names. */
const actorKeysOf = (actor: ActorDefinition | undefined): ReadonlyArray<string> =>
	actor === undefined ? [] : Array.isArray(actor) ? (actor as ReadonlyArray<string>) : Object.keys(actor)

/**
 * The problems of one tag's definition that `define`'s type refuses, checked again when it runs (the definition
 * may be cast), and a payload field and backlink of one name (DR-67).
 */
const problemsOf = (
	tag: string,
	definition: EventDefinition,
	all: ReadonlyMap<string, unknown>
): ReadonlyArray<RegistryProblem> => {
	const problems: Array<RegistryProblem> = []
	const backlinks = definition.backlinks ?? {}
	const clash = Object.keys(backlinks).filter((key) => Object.hasOwn(definition.payload, key))
	if (clash.length > 0)
		problems.push({
			tag,
			message: `"${tag}" has a payload field and a backlink both named ${clash.map((key) => `"${key}"`).join(", ")}; rename one (a command's input holds both)`,
		})
	for (const target of new Set(Object.values(backlinks).flatMap(targetsOf)))
		if (!all.has(target)) problems.push({ tag, message: `"${tag}" backlinks "${target}", which no domain defines` })
	const actor = actorKeysOf(definition.actor)
	for (const key of actor)
		if (!Object.hasOwn(backlinks, key))
			problems.push({ tag, message: `"${tag}" names "${key}" as an actor backlink, but declares no backlink "${key}"` })
	const oneFactPer = definition.oneFactPer
	if ((oneFactPer === "content" || oneFactPer === "content-per-run") && actor.length === 0)
		problems.push({
			tag,
			message: `"${tag}" is one fact per "${oneFactPer}" but names no actor; "${oneFactPer}" needs an \`actor\` (a backlink to who acts), or name the fields that make one fact: oneFactPer: ["…"]`,
		})
	if (Array.isArray(oneFactPer))
		for (const name of oneFactPer as ReadonlyArray<string>)
			if (!Object.hasOwn(definition.payload, name) && !Object.hasOwn(backlinks, name))
				problems.push({
					tag,
					message: `"${tag}"'s oneFactPer key names "${name}", which is neither a payload field nor a backlink`,
				})
	return problems
}
