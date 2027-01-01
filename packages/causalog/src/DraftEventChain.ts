import { Cause, Exit, Schema } from "effect"

import type { DateTime } from "effect"
import { withDecodeFailure } from "./ChainDecodeFailure.js"
import { actorPrincipalsOf } from "./EventRegistry.js"
import type {
	EmittableTag,
	OptionalBacklink,
	WriteOptionalBacklinkKeys,
	WriteRequiredBacklinkKeys,
	AnyRegistry,
	UnwrapBacklinkTarget,
	WritePayloadEncoded,
	SchemaNoContext,
} from "./EventRegistry.js"
import type { DistributedEventId, EventId } from "./GraphNode.js"

/**
 * The schema writer inputs are decoded with: the event's current shape, never
 * the read schema (which also accepts previous shapes via `revisePayload`
 * upcasts), so a writer can never produce an old shape. Hand-built registry
 * definitions without `currentPayload` fall back to `payload`.
 */
const writeSchema = (definition: {
	readonly payload: SchemaNoContext
	readonly currentPayload?: Schema.Struct<Schema.Struct.Fields>
}): SchemaNoContext =>
	(definition.currentPayload as SchemaNoContext | undefined) ?? definition.payload

// ============================================================================
// Core Types
// ============================================================================

/**
 * A symbolic reference to a node within a chain.
 * The Tag type preserves which event type this reference points to.
 */
type NodeRef<Tag extends string = string> = {
	readonly _brand: "NodeRef"
	readonly name: string
	readonly tag: Tag
}

/**
 * An input slot that must be provided from outside the chain.
 * These are "holes" that need to be filled either by:
 * - Direct provision of an EventId
 * - Composition with another chain that outputs a matching ref
 */
type InputSlot<Tag extends string = string, Name extends string = string> = {
	readonly _brand: "InputSlot"
	readonly name: Name
	readonly tag: Tag
}

/**
 * Type guard for NodeRef
 *
 * **Example** (What a draft backlink holds)
 *
 * ```ts
 * import { DraftEventChain } from "causalog/store"
 * import { isNodeRef } from "causalog/store/authoring"
 * import { library } from "./library.js"
 *
 * const chain = DraftEventChain.make(library)
 *   .add("book", { tag: "BookAdded", payload: { title: "Seeing Like a State", isbn: "978-0300078152" }, backlinks: {} })
 *   .add("loan", (ctx) => ({
 *     tag: "BookLoaned",
 *     payload: { day: "2026-12-14" },
 *     backlinks: { book: ctx.refs.book, member: ctx.input("member", "MemberRegistered") },
 *   }))
 *
 * // `book` refers to a node of this chain; `member` is a slot another chain fills.
 * export const refers = Object.values(chain.nodes[1]!.backlinks).map(isNodeRef) // [true, false]
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const isNodeRef = (value: unknown): value is NodeRef => {
	return (
		typeof value === "object" && value !== null && "_brand" in value && value._brand === "NodeRef"
	)
}

/**
 * Type guard for InputSlot
 *
 * **Example** (A slot still to fill)
 *
 * ```ts
 * import { DraftEventChain } from "causalog/store"
 * import { isInputSlot } from "causalog/store/authoring"
 * import { library } from "./library.js"
 *
 * const lend = DraftEventChain.make(library).add("loan", (ctx) => ({
 *   tag: "BookLoaned",
 *   payload: { day: "2026-12-14" },
 *   backlinks: { book: ctx.input("book", "BookAdded"), member: ctx.input("member", "MemberRegistered") },
 * }))
 *
 * // Both backlinks are slots: another chain must fill them before an append.
 * export const open = Object.values(lend.nodes[0]!.backlinks).map(isInputSlot) // [true, true]
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const isInputSlot = (value: unknown): value is InputSlot => {
	return (
		typeof value === "object" && value !== null && "_brand" in value && value._brand === "InputSlot"
	)
}

/**
 * Creates a typed node reference.
 */
const nodeRef = <Tag extends string>(name: string, tag: Tag): NodeRef<Tag> => ({
	_brand: "NodeRef",
	name,
	tag,
})

/**
 * Creates an input slot that must be filled.
 */
const inputSlot = <Name extends string, Tag extends string>(
	name: Name,
	tag: Tag
): InputSlot<Tag, Name> => ({
	_brand: "InputSlot",
	name,
	tag,
})

// ============================================================================
// Backlink Value Types
// ============================================================================

/**
 * A backlink value can be:
 * - An existing EventId (from the event store)
 * - A NodeRef (reference to a node defined earlier in the same chain)
 * - An InputSlot (a hole that must be filled from outside)
 */
type BacklinkValue<Tag extends string> = EventId<Tag> | NodeRef<Tag> | InputSlot<Tag>

/**
 * Backlinks for an event in a chain, allowing all three types. An optional
 * backlink of the registry (`Registry.optional(…)`, in `define` or in
 * `addBacklink(tag, { key: Registry.optional("Tag") }, { migrate })`) stays
 * optional here too: a writer may omit the key entirely, exactly as `.add`'s
 * `ConstrainedBacklinks` allows.
 *
 * @since 0.1.0
 * @public
 */
export type ChainBacklinks<
	EReg extends AnyRegistry,
	Tag extends keyof EReg["events"] & string,
> = {
	readonly [K in WriteRequiredBacklinkKeys<EReg["events"][Tag]["backlinks"]> &
		string]: EReg["events"][Tag]["backlinks"][K] extends readonly string[]
		? BacklinkValue<EReg["events"][Tag]["backlinks"][K][number] & string>
		: BacklinkValue<UnwrapBacklinkTarget<EReg["events"][Tag]["backlinks"][K]> & string>
} & {
	readonly [K in WriteOptionalBacklinkKeys<EReg["events"][Tag]["backlinks"]> & string]?: BacklinkValue<
		UnwrapBacklinkTarget<EReg["events"][Tag]["backlinks"][K]> & string
	>
}

// ============================================================================
// Node Definition
// ============================================================================

/**
 * An event definition within a draft chain.
 * `name` is `null` for unnamed (anonymous) nodes added via `append()`.
 */
interface DraftNode<
	EReg extends AnyRegistry,
	Tag extends keyof EReg["events"] & string = keyof EReg["events"] & string,
> {
	readonly name: string | null
	readonly tag: Tag
	readonly payload: Schema.Schema.Type<EReg["events"][Tag]["payload"]>
	readonly backlinks: ChainBacklinks<EReg, Tag>
	/** When the event actually happened. If omitted, the store sets it to DateTime.now at append time. */
	readonly occurredAt?: DateTime.Utc
}

/**
 * Builds a `DraftNode<EReg>` from a node resolved for one specific `Tag`,
 * widening it from `Tag`'s own backlink shape to the chain's heterogeneous
 * node array element type (`DraftNode<EReg>` defaults `Tag` to the full tag
 * union).
 *
 * TS limitation: indexed access over a union of tags distributes member by
 * member, so `ChainBacklinks<EReg, Tag>` for one literal `Tag` is not a
 * subtype of `ChainBacklinks<EReg, keyof EReg["events"] & string>` for the
 * union — each tag's backlinks have different keys, and nothing reconciles a
 * value checked against one tag's keys with the union's. Confirmed by
 * removing the cast: tsgo TS2345, "Types of property 'backlinks' are
 * incompatible ... Type 'ChainBacklinks<EReg, Tag>' is not assignable to
 * type 'ChainBacklinks<EReg, keyof EReg["events"] & string>'." Centralized
 * here instead of once per call site that appends a node.
 */
function toDraftNode<
	EReg extends AnyRegistry,
	Tag extends keyof EReg["events"] & string,
>(node: {
	readonly name: string | null
	readonly tag: Tag
	readonly payload: Schema.Schema.Type<EReg["events"][Tag]["payload"]>
	readonly backlinks: ChainBacklinks<EReg, Tag>
	readonly occurredAt?: DateTime.Utc
}): DraftNode<EReg> {
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- see doc comment above
	return node as any
}

/**
 * Builds the node `add` appends, decoding its payload with the
 * tag's write schema. A payload that fails to decode does not throw here:
 * the node keeps the payload as given and carries the failure, which the
 * store reports as a `DraftPayloadInvalid` when the chain is appended.
 */
function decodeNode<EReg extends AnyRegistry, Tag extends keyof EReg["events"] & string>(
	registry: EReg,
	name: string | null,
	event: {
		readonly tag: Tag
		readonly payload: unknown
		readonly backlinks: object
		readonly occurredAt?: DateTime.Utc
	}
): DraftNode<EReg> {
	const decoded = Schema.decodeUnknownExit(writeSchema(registry.events[event.tag]))(event.payload)
	const node = toDraftNode<EReg, Tag>({
		name,
		tag: event.tag,
		// On a failure the payload is the undecoded input; the node never reaches
		// a store's encoder (see `decodeFailureOf`).
		payload: (Exit.isSuccess(decoded) ? decoded.value : event.payload) as Schema.Schema.Type<
			EReg["events"][Tag]["payload"]
		>,
		backlinks: event.backlinks as ChainBacklinks<EReg, Tag>,
		occurredAt: event.occurredAt,
	})
	if (Exit.isSuccess(decoded)) return node
	const error = Cause.squash(decoded.cause)
	return withDecodeFailure(node, error instanceof Error ? error.message : String(error))
}

/** The actor's principal ids an actor backlink is filled from (`Actor.Principals`). */
export type ActorPrincipals = {
	readonly account?: string
	readonly person?: string
	readonly device?: string
	readonly service?: string
}

/**
 * `node` with each of its tag's actor backlinks that it does not set filled
 * from the principal of its kind; one the actor lacks stays absent, and one
 * the node sets is kept (the command pipeline refuses a value that is not the
 * actor's, `ActorBacklinkMismatched`).
 */
function fillActor<EReg extends AnyRegistry>(
	registry: EReg,
	node: DraftNode<EReg>,
	principals: ActorPrincipals
): DraftNode<EReg> {
	const actorKeys = actorPrincipalsOf(registry, node.tag)
	if (actorKeys.length === 0) return node
	const backlinks: Record<string, unknown> = { ...(node.backlinks as object) }
	let filled = false
	for (const [key, kind] of actorKeys) {
		const id = principals[kind]
		if (backlinks[key] !== undefined || id === undefined) continue
		backlinks[key] = id
		filled = true
	}
	return filled ? ({ ...node, backlinks } as DraftNode<EReg>) : node
}

/**
 * The required inputs after adding the input slots among `backlinks`. A slot
 * name already required with another tag is an error, not an overwrite.
 */
function requireSlots(
	required: ReadonlyMap<string, string>,
	backlinks: object
): Map<string, string> {
	const next = new Map(required)
	for (const value of Object.values(backlinks)) {
		if (!isInputSlot(value)) continue
		const existing = next.get(value.name)
		if (existing !== undefined && existing !== value.tag) {
			throw new Error(
				`DraftEventChain: Input "${value.name}" is required as ${existing} and as ${value.tag}.`
			)
		}
		next.set(value.name, value.tag)
	}
	return next
}

// ============================================================================
// Type-Level Tracking (internal aliases — re-exported via namespace below)
// ============================================================================

type DefinedNodes = Record<string, string>
type RequiredInputs = Record<string, string>

// ============================================================================
// Constrained Backlinks Type
// ============================================================================

/**
 * Helper: Returns NodeRef if any defined node has a matching tag, otherwise never.
 */
type ValidNodeRefForBacklink<RequiredTag extends string, Defined extends DefinedNodes> = {
	[N in keyof Defined]: Defined[N] extends RequiredTag ? NodeRef<Defined[N]> : never
}[keyof Defined]

/**
 * Helper: Returns InputSlot for the required tag.
 */
type InputSlotForBacklink<RequiredTag extends string> = InputSlot<RequiredTag>

/**
 * Backlinks constrained by what's available (defined nodes) and what can be requested (input slots).
 */
type ConstrainedBacklinks<
	EReg extends AnyRegistry,
	Tag extends keyof EReg["events"] & string,
	Defined extends DefinedNodes,
> = {
	// Required backlinks — must be provided (an actor backlink is filled, never given)
	readonly [K in Exclude<
		WriteRequiredBacklinkKeys<EReg["events"][Tag]["backlinks"]>,
		ActorKeysOf<EReg["events"][Tag]>
	> &
		string]: EReg["events"][Tag]["backlinks"][K] extends readonly string[]
		?
				| DistributedEventId<EReg["events"][Tag]["backlinks"][K][number] & string>
				| ValidNodeRefForBacklink<EReg["events"][Tag]["backlinks"][K][number] & string, Defined>
				| InputSlotForBacklink<EReg["events"][Tag]["backlinks"][K][number] & string>
		: EReg["events"][Tag]["backlinks"][K] extends OptionalBacklink<infer Target extends string>
			? // A `"from-now"` key: required of writers, its target unwrapped.
				| DistributedEventId<Target>
				| ValidNodeRefForBacklink<Target, Defined>
				| InputSlotForBacklink<Target>
			:
				| EventId<EReg["events"][Tag]["backlinks"][K] & string>
				| ValidNodeRefForBacklink<EReg["events"][Tag]["backlinks"][K] & string, Defined>
				| InputSlotForBacklink<EReg["events"][Tag]["backlinks"][K] & string>
} & {
	// Optional backlinks — may be omitted
	readonly [K in Exclude<
		WriteOptionalBacklinkKeys<EReg["events"][Tag]["backlinks"]>,
		ActorKeysOf<EReg["events"][Tag]>
	> &
		string]?:
		| DistributedEventId<UnwrapBacklinkTarget<EReg["events"][Tag]["backlinks"][K]> & string>
		| ValidNodeRefForBacklink<
				UnwrapBacklinkTarget<EReg["events"][Tag]["backlinks"][K]> & string,
				Defined
		  >
		| InputSlotForBacklink<UnwrapBacklinkTarget<EReg["events"][Tag]["backlinks"][K]> & string>
} & {
	// Actor backlinks — pre-filled from the running actor (`Registry.define`'s `actor`); not settable
	readonly [K in ActorKeysOf<EReg["events"][Tag]>]?: never
}

/**
 * The actor backlink keys of an event definition, as `Registry.define` types
 * them; none for a registry that types them as plain strings (`.add`).
 */
export type ActorKeysOf<Definition> = Definition extends { readonly actorBacklinks: ReadonlyArray<infer K> }
	? string extends K
		? never
		: K & string
	: never

// ============================================================================
// Refs Object for Callbacks
// ============================================================================

/**
 * Object passed to add() callbacks, providing access to:
 * - refs: previously defined nodes
 * - input: function to create input slots
 */
type BuilderContext<_EReg extends AnyRegistry, Defined extends DefinedNodes> = {
	readonly refs: {
		readonly [N in keyof Defined & string]: NodeRef<Defined[N]>
	}
	readonly input: <Name extends string, Tag extends string>(
		name: Name,
		tag: Tag
	) => InputSlot<Tag, Name>
}

// ============================================================================
// Extract Input Slots from Backlinks
// ============================================================================

/**
 * Extracts input slot requirements from a backlinks object at the type level.
 */
type ExtractInputsFromBacklinks<Backlinks> = {
	[K in keyof Backlinks as Backlinks[K] extends InputSlot<infer _Tag, infer Name>
		? Name
		: never]: Backlinks[K] extends InputSlot<infer Tag, infer _Name> ? Tag : never
}

// ============================================================================
// Compile-time naming checks
// ============================================================================

// A call that would break a naming rule gets, for the parameter at fault, an
// object type whose one property's name is the message and whose value is the
// name at fault: the compiler then prints both where the argument is (the idiom
// `EmitsWithin` and `Registry.define`'s checks use). Each is written out where
// it is used, so a message never shows an alias of its own.

type Simplify<T> = { [K in keyof T]: T[K] } & {}

// `any` for the three non-extracted positions, not their declared
// constraints: `DraftEventChain`'s type parameters are neither covariant nor contravariant (each
// appears in both input and output positions across its methods — e.g.
// `compose`'s `other` parameter), so `SomeChain extends
// DraftEventChain<AnyRegistry, ...>` fails to match a chain whose
// actual registry is a proper subtype, exactly the structural check these
// four helpers need to work for every chain. Confirmed by substituting the
// constraint types: tsgo TS2741/TS2345 across every call site that composes
// or concats two differently-registry-typed chains. `any` is the only
// position-filler that is assignable both ways regardless of variance.
/* eslint-disable @typescript-eslint/no-explicit-any -- see comment above */
type DefinedOf<C> = C extends DraftEventChain<any, infer D, any, any, any> ? D : never
type RequiredOf<C> = C extends DraftEventChain<any, any, infer R, any, any> ? R : never
type AppendedOf<C> = C extends DraftEventChain<any, any, any, infer A, any> ? A : never
type RegistryOf<C> = C extends DraftEventChain<infer R, any, any, any, any> ? R : never
/* eslint-enable @typescript-eslint/no-explicit-any */

type IsDynamic<T extends readonly unknown[]> = number extends T["length"] ? true : false

// The keyof check first keeps a generic Name usable on a chain with no names yet.
type FreshName<Name extends string, Defined> = [keyof Defined] extends [never]
	? unknown
	: Name extends keyof Defined
		? { readonly "node name already defined in this chain": Name }
		: unknown

type NamesWithTag<Defined, Tag> = {
	[N in keyof Defined & string]: Defined[N] extends Tag ? N : never
}[keyof Defined & string]

type SlotConflicts<A, B> = {
	[K in keyof A & keyof B]: A[K] extends B[K] ? (B[K] extends A[K] ? never : K) : K
}[keyof A & keyof B]

type DisjointNames<Defined, OtherDefined> = [keyof Defined & keyof OtherDefined] extends [never]
	? unknown
	: { readonly "node name defined in both chains": keyof Defined & keyof OtherDefined & string }

/**
 * The keys of a `compose` mapping or a `provide` input whose value is
 * defined: a key mapped to `undefined` (or to a type that may be
 * `undefined`) fills nothing, so its slot stays required. An `any` value
 * counts as filled.
 */
type FilledKeys<T> = {
	[K in keyof T]-?: 0 extends 1 & T[K] ? K : undefined extends T[K] ? never : K
}[keyof T]

type MappingCheck<Required, OtherRequired, Mapping> = [
	Exclude<keyof Mapping, keyof OtherRequired>,
] extends [never]
	? [SlotConflicts<Required, Omit<OtherRequired, FilledKeys<Mapping>>>] extends [never]
		? unknown
		: {
				readonly "input slot required with different event tags by the two chains": SlotConflicts<
					Required,
					Omit<OtherRequired, FilledKeys<Mapping>>
				> &
					string
			}
	: { readonly "input slot not required by the composed chain": Exclude<keyof Mapping, keyof OtherRequired> & string }

/**
 * What an event's `tag` may be: `Tag` when the chain accepts it, otherwise
 * `Tag` and a refusal it lacks (a command's `handle` gets a chain of its
 * `emits`). For an event written as an object the error sits on the `tag` the
 * caller wrote; for one a callback returns, on that callback. A union, not a
 * conditional on `Emits`, so that a chain of fewer tags is still assignable to
 * one of every tag (a handler written against `DraftEventChain<Reg>`).
 */
type WithinEmits<Tag extends string, Emits extends string> = Tag &
	(Emits | { readonly "tag outside the command's emits (add it to emits)": Tag })

/** An event added to a chain: its tag, payload, backlinks and optional time. */
type EventDefinition<
	EReg extends AnyRegistry,
	Tag extends keyof EReg["events"] & string,
	Backlinks,
	Emits extends string = string,
> = {
	readonly tag: WithinEmits<Tag, Emits>
	readonly payload: WritePayloadEncoded<EReg["events"][Tag]>
	readonly backlinks: Backlinks
	readonly occurredAt?: DateTime.Utc
}

/** `add`'s event argument: the definition, or a callback building it from `ctx`. */
type EventOrFn<
	EReg extends AnyRegistry,
	Defined extends DefinedNodes,
	Tag extends keyof EReg["events"] & string,
	Backlinks,
	Emits extends string = string,
> =
	| EventDefinition<EReg, Tag, Backlinks, Emits>
	| ((ctx: BuilderContext<EReg, Defined>) => EventDefinition<EReg, Tag, Backlinks, Emits>)

// ============================================================================
// DraftEventChain
// ============================================================================

/**
 * A draft event chain that tracks:
 * - Defined: nodes that will be created (outputs)
 * - Required: input slots that must be filled (inputs)
 *
 * - Emits: the tags `add` accepts (every tag, but in a command's `handle`,
 *   whose chain takes only the tags its `emits` lists)
 *
 * A chain can only be appended when Required is empty ({}).
 * Chains can be composed to fill input requirements.
 *
 * **Example** (Composing two chains)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { EventStore } from "causalog"
 * import { Memory } from "causalog/memory"
 * import { DraftEventChain } from "causalog/store"
 * import { library } from "./library.js"
 *
 * // A loan of a book to a member: two input slots, filled by another chain.
 * const lend = DraftEventChain.make(library).add("loan", (ctx) => ({
 *   tag: "BookLoaned",
 *   payload: { day: "2026-12-14" },
 *   backlinks: { book: ctx.input("book", "BookAdded"), member: ctx.input("member", "MemberRegistered") },
 * }))
 *
 * const register = DraftEventChain.make(library)
 *   .add("book", { tag: "BookAdded", payload: { title: "Seeing Like a State", isbn: "978-0300078152" }, backlinks: {} })
 *   .add("member", { tag: "MemberRegistered", payload: { name: "Mary" }, backlinks: {} })
 *
 * // `register` fills both slots: none is left, so a store appends the chain.
 * export const names = Effect.flatMap(EventStore.for(library), (store) =>
 *   store.append(register.compose(lend, { book: "book", member: "member" }))
 * ).pipe(Effect.map((result) => Object.keys(result.ids)), Effect.provide(Memory.layer(library))) // ["book", "member", "loan"]
 * ```
 *
 * @since 0.1.0
 * @public
 */
export class DraftEventChain<
	EReg extends AnyRegistry,
	Defined extends DefinedNodes = {},
	Required extends RequiredInputs = {},
	Appended extends string = never,
	Emits extends string = string,
> {
	private constructor(
		readonly registry: EReg,
		readonly nodes: ReadonlyArray<DraftNode<EReg>>,
		private readonly definedNames: Map<string, string>,
		private readonly requiredInputs: Map<string, string>,
		private readonly principals: ActorPrincipals | undefined = undefined
	) {}

	/**
	 * Creates a new empty draft chain. With `principals` (the command pipeline
	 * passes the running actor's), each actor backlink of an added event is
	 * pre-filled from the principal of its kind (`Registry.define`'s `actor`);
	 * the type does not let `add` set one.
	 *
	 * **Example** (A chain of three events, the last referring to the first two)
	 *
	 * ```ts
	 * import { Effect } from "effect"
	 * import { EventStore } from "causalog"
	 * import { Memory } from "causalog/memory"
	 * import { DraftEventChain } from "causalog/store"
	 * import { library } from "./library.js"
	 *
	 * const chain = DraftEventChain.make(library)
	 *   .add("book", { tag: "BookAdded", payload: { title: "Seeing Like a State", isbn: "978-0300078152" }, backlinks: {} })
	 *   .add("member", { tag: "MemberRegistered", payload: { name: "Mary" }, backlinks: {} })
	 *   .add("loan", (ctx) => ({
	 *     tag: "BookLoaned",
	 *     payload: { day: "2026-12-14" },
	 *     backlinks: { book: ctx.refs.book, member: ctx.refs.member },
	 *   }))
	 *
	 * export const appended = Effect.flatMap(EventStore.for(library), (store) => store.append(chain)).pipe(
	 *   Effect.map((result) => result.appended.length), // 3
	 *   Effect.provide(Memory.layer(library))
	 * )
	 * ```
	 *
	 * @since 0.1.0
	 * @public
	 */
	static make<EReg extends AnyRegistry>(
		registry: EReg,
		options?: { readonly principals?: ActorPrincipals }
	): DraftEventChain<EReg, {}, {}, never> {
		return new DraftEventChain(registry, [], new Map(), new Map(), options?.principals)
	}

	/**
	 * This chain with every actor backlink still absent filled from
	 * `principals` (a principal the actor lacks fills nothing). The command
	 * pipeline calls it on the handler's chain, so nodes of a chain composed in
	 * from elsewhere are filled too.
	 *
	 * @internal
	 */
	withActor(principals: ActorPrincipals): DraftEventChain<EReg, Defined, Required, Appended, Emits> {
		return new DraftEventChain(
			this.registry,
			this.nodes.map((node) => fillActor(this.registry, node, principals)),
			new Map(this.definedNames),
			new Map(this.requiredInputs),
			principals
		)
	}

	/**
	 * Adds an event to the chain: `add(name, event)` adds a named node,
	 * `add(event)` an anonymous one.
	 *
	 * The event definition, or a callback receiving `ctx`, can reference:
	 * - previously named nodes via `ctx.refs`
	 * - input slots to be filled later via `ctx.input(name, tag)`
	 * - existing `EventId` values
	 *
	 * A named node can be referenced by later nodes and appears in the append
	 * result's `ids`. An anonymous node is appended and persisted like any
	 * other, but nothing can reference it and it has no `ids` entry: for
	 * side-effect events (an audit entry) in the same causal sequence.
	 */
	add<
		Name extends string,
		// Deprecated tags are excluded: they can no longer be emitted.
		Tag extends EmittableTag<EReg> & keyof EReg["events"] & string,
		Backlinks extends ConstrainedBacklinks<EReg, Tag, Defined>,
	>(
		name: Name & FreshName<Name, Defined>,
		eventOrFn: EventOrFn<EReg, Defined, Tag, Backlinks, Emits>
	): DraftEventChain<
		EReg,
		// A tag outside `Emits` is refused at its `tag`, and kept out of the chain's tags so it is refused once.
		Defined & { [K in Name]: Tag & Emits },
		Required & ExtractInputsFromBacklinks<Backlinks>,
		Appended,
		Emits
	>
	add<
		// Deprecated tags are excluded: they can no longer be emitted.
		Tag extends EmittableTag<EReg> & keyof EReg["events"] & string,
		Backlinks extends ConstrainedBacklinks<EReg, Tag, Defined>,
	>(
		eventOrFn: EventOrFn<EReg, Defined, Tag, Backlinks, Emits>
	): DraftEventChain<
		EReg,
		Defined,
		Required & ExtractInputsFromBacklinks<Backlinks>,
		Appended | (Tag & Emits),
		Emits
	>
	add(
		...args:
			| readonly [name: string, eventOrFn: EventOrFn<EReg, Defined, string, object>]
			| readonly [eventOrFn: EventOrFn<EReg, Defined, string, object>]
	): DraftEventChain<EReg, DefinedNodes, RequiredInputs, string, Emits> {
		const [name, eventOrFn] = args.length === 2 ? args : [null, args[0]]
		if (name !== null && this.definedNames.has(name)) {
			throw new Error(`DraftEventChain: Node name "${name}" is already defined.`)
		}
		const event = typeof eventOrFn === "function" ? eventOrFn(this.buildContext()) : eventOrFn
		const newDefined = new Map(this.definedNames)
		if (name !== null) newDefined.set(name, event.tag)
		const node = decodeNode(this.registry, name, event)
		return new DraftEventChain(
			this.registry,
			[...this.nodes, this.principals === undefined ? node : fillActor(this.registry, node, this.principals)],
			newDefined,
			requireSlots(this.requiredInputs, event.backlinks),
			this.principals
		)
	}

	/**
	 * Composes this chain with another chain, where this chain's outputs
	 * can satisfy the other chain's input requirements.
	 *
	 * Checked at compile time (and again at runtime): the two chains define
	 * disjoint node names; each mapping key is an input slot of `other` and
	 * each value names a node of this chain with that slot's tag; an unmapped
	 * slot both chains require has the same tag in both (it then merges).
	 *
	 * @param other - The chain to append
	 * @param mapping - Maps other's input slot names to this chain's node names
	 */
	compose<
		OtherDefined extends DefinedNodes,
		OtherRequired extends RequiredInputs,
		OtherAppended extends string,
		const Mapping extends {
			readonly [K in keyof OtherRequired]?: NamesWithTag<Defined, OtherRequired[K]>
		},
	>(
		other: DraftEventChain<EReg, OtherDefined, OtherRequired, OtherAppended> &
			DisjointNames<Defined, OtherDefined>,
		mapping: Mapping & MappingCheck<Required, OtherRequired, Mapping>
	): DraftEventChain<
		EReg,
		Simplify<Defined & OtherDefined>,
		Simplify<Required & Omit<OtherRequired, FilledKeys<Mapping>>>,
		Appended | OtherAppended,
		Emits
	> {
		// A slot mapped to `undefined` is not filled: it stays required (B23).
		const mappingByName = mapping as Record<string, string | undefined>
		const conflictingSlot = Array.from(other.requiredInputs).find(
			([name, tag]) =>
				mappingByName[name] === undefined &&
				this.requiredInputs.has(name) &&
				this.requiredInputs.get(name) !== tag
		)
		if (conflictingSlot) {
			const [name, tag] = conflictingSlot
			throw new Error(
				`DraftEventChain.compose: Input "${name}" is required as ${this.requiredInputs.get(name)} ` +
					`by the source chain and as ${tag} by the target chain.`
			)
		}

		// Validate mapping: each mapped input must match tag types
		for (const [inputName, nodeName] of Object.entries(mapping)) {
			if (nodeName === undefined) continue

			const inputTag = other.requiredInputs.get(inputName)
			const nodeTag = this.definedNames.get(nodeName as string)

			if (!inputTag) {
				throw new Error(
					`DraftEventChain.compose: Input "${inputName}" is not required by the target chain.`
				)
			}
			if (!nodeTag) {
				throw new Error(
					`DraftEventChain.compose: Node "${nodeName}" is not defined in the source chain.`
				)
			}
			if (inputTag !== nodeTag) {
				throw new Error(
					`DraftEventChain.compose: Type mismatch for "${inputName}". ` +
						`Expected ${inputTag}, got ${nodeTag} from node "${nodeName}".`
				)
			}
		}

		// Merge defined nodes (check for conflicts)
		const newDefined = new Map(this.definedNames)
		for (const [name, tag] of other.definedNames) {
			if (newDefined.has(name)) {
				throw new Error(`DraftEventChain.compose: Node name "${name}" exists in both chains.`)
			}
			newDefined.set(name, tag)
		}

		// Transform other's nodes: replace InputSlots with NodeRefs where mapped
		const transformedNodes: DraftNode<EReg>[] = other.nodes.map((node) => {
			const transformedBacklinks: Record<string, BacklinkValue<string>> = {}
			const backlinkEntries = Object.entries(node.backlinks) as ReadonlyArray<
				[string, BacklinkValue<string>]
			>

			for (const [key, value] of backlinkEntries) {
				if (isInputSlot(value)) {
					const mappedNodeName = mappingByName[value.name]
					if (mappedNodeName) {
						// Replace input slot with node ref
						transformedBacklinks[key] = nodeRef(mappedNodeName, value.tag)
					} else {
						// Keep as input slot (unsatisfied)
						transformedBacklinks[key] = value
					}
				} else {
					transformedBacklinks[key] = value
				}
			}

			return { ...node, backlinks: transformedBacklinks } as DraftNode<EReg>
		})

		// Merge required inputs: this chain's + other's unsatisfied
		const newRequired = new Map(this.requiredInputs)
		for (const [name, tag] of other.requiredInputs) {
			if (mappingByName[name] === undefined) {
				newRequired.set(name, tag)
			}
		}

		return new DraftEventChain(
			this.registry,
			[...this.nodes, ...transformedNodes],
			newDefined,
			newRequired,
			this.principals
		)
	}

	/**
	 * Provides values for input slots, returning a chain with fewer requirements.
	 *
	 * @param inputs - Map of input slot names to EventId values
	 */
	provide<
		Inputs extends {
			[K in keyof Required]?: DistributedEventId<Required[K] & string>
		},
	>(inputs: Inputs): DraftEventChain<EReg, Defined, Omit<Required, FilledKeys<Inputs>>, Appended, Emits> {
		// Transform nodes: replace InputSlots with provided IDs. An input given as
		// `undefined` provides nothing: its slot and backlink stay (B23).
		const inputsByName = inputs as Record<string, BacklinkValue<string> | undefined>
		const transformedNodes: DraftNode<EReg>[] = this.nodes.map((node) => {
			const transformedBacklinks: Record<string, BacklinkValue<string>> = {}
			const backlinkEntries = Object.entries(node.backlinks) as ReadonlyArray<
				[string, BacklinkValue<string>]
			>

			for (const [key, value] of backlinkEntries) {
				const provided = isInputSlot(value) ? inputsByName[value.name] : undefined
				if (provided !== undefined) {
					transformedBacklinks[key] = provided
				} else {
					transformedBacklinks[key] = value
				}
			}

			return { ...node, backlinks: transformedBacklinks } as DraftNode<EReg>
		})

		// Remove provided inputs from required
		const newRequired = new Map(this.requiredInputs)
		for (const [name, provided] of Object.entries(inputsByName)) {
			if (provided !== undefined) newRequired.delete(name)
		}

		return new DraftEventChain(
			this.registry,
			transformedNodes,
			new Map(this.definedNames),
			newRequired,
			this.principals
		)
	}

	/**
	 * The chain's input slots, by name and tag: what `compose` or `provide`
	 * must fill before the chain can be appended (empty when it is satisfied).
	 */
	get required(): ReadonlyArray<{ name: string; tag: string }> {
		return Array.from(this.requiredInputs.entries()).map(([name, tag]) => ({
			name,
			tag,
		}))
	}

	/**
	 * The chain's named nodes, by name and tag, in the order they were added.
	 */
	get defined(): ReadonlyArray<{ name: string; tag: string }> {
		return Array.from(this.definedNames.entries()).map(([name, tag]) => ({
			name,
			tag,
		}))
	}

	/**
	 * Builds the context object for add() callbacks.
	 */
	private buildContext(): BuilderContext<EReg, Defined> {
		const refs: Record<string, NodeRef> = {}
		for (const [name, tag] of this.definedNames.entries()) {
			refs[name] = nodeRef(name, tag)
		}

		// TS limitation: `refs` is built from `this.definedNames`, a runtime
		// `Map<string,string>` with no connection to the type-level `Defined`
		// map, so its inferred type is the general `Record<string, NodeRef<string>>`
		// — not the mapped type `{ [N in keyof Defined & string]: NodeRef<Defined[N]> }`
		// `BuilderContext` declares, which only a per-key proof could satisfy.
		// Confirmed by removing the cast: tsgo TS2322, "Type 'Record<string,
		// NodeRef<string>>' is not assignable to type '{ readonly [N in keyof
		// Defined & string]: NodeRef<Defined[N]>; }'."
		return {
			// eslint-disable-next-line @typescript-eslint/no-explicit-any -- see comment above
			refs: refs as any,
			input: inputSlot,
		}
	}
}

// ============================================================================
// Errors
// ============================================================================

/**
 * A node's payload is not one its event's schema accepts: it did not decode
 * when the chain was built, or did not encode when the chain was appended.
 * `node` is the node's name in the chain (its tag for an anonymous node),
 * `message` what the schema said. Fix the payload.
 *
 * @since 0.1.0
 * @public
 */
export class DraftPayloadInvalid extends Schema.TaggedError<DraftPayloadInvalid>()("DraftPayloadInvalid", {
	node: Schema.String,
	message: Schema.String,
}) {}

/**
 * Why a chain's reference did not resolve: it names a node the chain does not
 * define before it (`undefined`), it is an input slot nothing satisfied
 * (`unsatisfiedSlot`), or the backlink was null (`nullBacklink`).
 */
export const ChainRefUnresolvedReason = Schema.Literals(["undefined", "unsatisfiedSlot", "nullBacklink"])
export type ChainRefUnresolvedReason = Schema.Schema.Type<typeof ChainRefUnresolvedReason>

/**
 * A backlink of the chain did not resolve to an id (`reason` says why): `ref`
 * is the name it refers to (the backlink key, for a null backlink), `node` the
 * node that holds it and `backlink` its key. A bug in the code that built the
 * chain: define the node earlier, or `provide` the input before appending.
 *
 * @since 0.1.0
 * @public
 */
export class ChainRefUnresolved extends Schema.TaggedError<ChainRefUnresolved>()("ChainRefUnresolved", {
	ref: Schema.String,
	reason: ChainRefUnresolvedReason,
	node: Schema.String,
	backlink: Schema.String,
}) {
	get message() {
		return this.reason === "undefined"
			? `Cannot resolve reference to "${this.ref}" in node "${this.node}": define that node earlier in the chain`
			: this.reason === "unsatisfiedSlot"
				? `Unsatisfied input slot "${this.ref}" in node "${this.node}": use provide() or compose() to satisfy every input before appending`
				: `Backlink "${this.backlink}" in node "${this.node}" resolved to null: a ctx.refs reference named a node the chain does not define`
	}
}

// ============================================================================
// concat — merge satisfied chains
// ============================================================================

/**
 * How `concat` treats the chains' node names: `"keep"` keeps them as they
 * are (two chains may not define the same name); `"indexed"` renames each
 * chain's names to `"<index>:<name>"`, so every chain keeps its own.
 */
type ConcatNames = "keep" | "indexed"

// `any` for the same invariance reason as DefinedOf/RequiredOf/AppendedOf/
// RegistryOf above: a concrete chain's `add`/`compose`/… use its
// EReg/Defined/Required/Appended in parameter position, so a real chain is
// not assignable to `DraftEventChain<AnyRegistry, DefinedNodes,
// RequiredInputs, string>` (confirmed: tsgo TS2345/TS2322 on every call site
// passing an actual chain built from a concrete registry).
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- see comment above
type AnyChain = DraftEventChain<any, any, any, any, any>

/** The names a fixed list of satisfied chains defines, or `never` when one is unfilled or two share a name. */
type FoldDefined<Chains extends readonly unknown[], Acc = {}> = Chains extends readonly [
	infer Head,
	...infer Tail,
]
	? keyof RequiredOf<Head> extends never
		? keyof DefinedOf<Head> & keyof Acc extends never
			? FoldDefined<Tail, Acc & DefinedOf<Head>>
			: never
		: never
	: Simplify<Acc>

/** `unknown` when `FoldDefined` folds the list; otherwise the refusal of the first chain at fault. */
type FoldCheck<Chains extends readonly unknown[], Acc = {}> = Chains extends readonly [infer Head, ...infer Tail]
	? keyof RequiredOf<Head> extends never
		? keyof DefinedOf<Head> & keyof Acc extends never
			? FoldCheck<Tail, Acc & DefinedOf<Head>>
			: {
					readonly 'node name defined by more than one chain (use { names: "indexed" })': keyof DefinedOf<Head> &
						keyof Acc &
						string
				}
		: {
				readonly "input slot unfilled: concat takes satisfied chains (provide or compose first)": keyof RequiredOf<Head> &
					string
			}
	: unknown

type IsUnion<T, All = T> = T extends unknown ? ([All] extends [T] ? false : true) : never

type NamedChain<C> = C extends unknown ? (keyof DefinedOf<C> extends never ? never : C) : never
type UnsatisfiedChain<C> = C extends unknown
	? keyof RequiredOf<C> extends never
		? never
		: C
	: never

type SatisfiedCheck<Chains extends readonly unknown[]> = [
	UnsatisfiedChain<Chains[number]>,
] extends [never]
	? unknown
	: { readonly "concat takes satisfied chains (provide or compose first)": UnfilledSlots<Chains[number]> }

/** The input slots, by name, of every chain of a union that has any. */
type UnfilledSlots<C> = C extends unknown ? keyof RequiredOf<C> & string : never

/**
 * `concat`'s compile-time checks: one registry type, satisfied chains, and,
 * with `names: "keep"`, a fixed list may not
 * define a name twice, and a list built at runtime (whose names the compiler
 * cannot list) may hold only chains without named events.
 */
type ConcatCheck<Chains extends readonly unknown[], Names extends ConcatNames> = Chains extends readonly []
	? { readonly "concat requires at least one chain": Chains }
	: true extends IsUnion<RegistryOf<Chains[number]>>
		? { readonly "concat takes chains built on one registry": RegistryOf<Chains[number]> }
		: Names extends "indexed"
		? SatisfiedCheck<Chains>
		: IsDynamic<Chains> extends true
			? [NamedChain<Chains[number]>] extends [never]
				? SatisfiedCheck<Chains>
				: {
						readonly 'a list built at runtime keeps no names (use { names: "indexed" })': ChainNames<
							NamedChain<Chains[number]>
						>
					}
			: FoldCheck<Chains>

type ChainNames<C> = C extends unknown ? keyof DefinedOf<C> & string : never
type TagOfName<C, Name> = C extends unknown
	? Name extends keyof DefinedOf<C>
		? DefinedOf<C>[Name]
		: never
	: never

/**
 * The names an indexed concat defines: each chain's names as the
 * `"<index>:<name>"` keys the stores' `ids` carry (B29).
 */
type IndexedDefined<C> =
	Simplify<{
		[Name in ChainNames<C> as `${number}:${Name}`]: TagOfName<C, Name>
	}> extends infer D extends DefinedNodes
		? D
		: never

type ConcatDefined<Chains extends readonly unknown[], Names extends ConcatNames> = Names extends "indexed"
	? IndexedDefined<Chains[number]>
	: IsDynamic<Chains> extends true
		? {}
		: FoldDefined<Chains> extends infer D extends DefinedNodes
			? D
			: never

/**
 * Builds a `DraftEventChain` from its parts, outside the class.
 *
 * TS2673: `DraftEventChain`'s constructor is private, reachable only from
 * inside the class — intentional, so the public surface is only
 * `make`/`add`/`compose`/`provide` and `concat`, never a bare
 * `new DraftEventChain(...)`. `concat` is a module-level function, not a
 * method, so this is the one place that privacy is bridged.
 */
function constructChain<
	EReg extends AnyRegistry,
	Defined extends DefinedNodes,
	Required extends RequiredInputs,
	Appended extends string,
>(
	registry: EReg,
	nodes: ReadonlyArray<DraftNode<EReg>>,
	definedNames: Map<string, string>,
	requiredInputs: Map<string, string>
): DraftEventChain<EReg, Defined, Required, Appended> {
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- see doc comment above
	return new (DraftEventChain as any)(registry, nodes, definedNames, requiredInputs)
}

/** A node's name and its refs, renamed to chain #index's `"<index>:<name>"`. */
function indexNode<EReg extends AnyRegistry>(
	index: number,
	node: DraftNode<EReg>
): DraftNode<EReg> {
	const indexed = (name: string) => `${index}:${name}`
	const backlinkEntries = Object.entries(node.backlinks) as ReadonlyArray<
		[string, BacklinkValue<string>]
	>
	// `Object.fromEntries` rebuilds an index-signature object; it is not the
	// mapped-type-over-one-tag `ChainBacklinks<EReg, Tag>` `toDraftNode`
	// declares, even though its content is exactly the source backlinks with
	// only `NodeRef` names rewritten — the same widening gap `toDraftNode`
	// itself documents.
	const indexedBacklinks = Object.fromEntries(
		backlinkEntries.map(([key, value]) => [
			key,
			isNodeRef(value) ? nodeRef(indexed(value.name), value.tag) : value,
		])
	) as ChainBacklinks<EReg, keyof EReg["events"] & string>
	return toDraftNode({
		...node,
		name: node.name === null ? null : indexed(node.name),
		backlinks: indexedBacklinks,
	})
}

/**
 * Concatenates satisfied chains (no unfilled input slot), all built on the
 * same registry object, into one, in list order. `names` says what happens
 * to their node names:
 *
 * - `"keep"` (the default): the result defines every chain's names as they
 *   are. Two chains defining the same name do not compile (and throw). A list
 *   built at runtime compiles only when its chains have no named events
 *   (built with `add(event)` only), since the compiler cannot list its names.
 * - `"indexed"`: each chain's names are renamed `"<index>:<name>"`, so two
 *   chains may define the same name and each resolves its own refs. The
 *   result defines the renamed names, which are the keys of the append's
 *   `ids` (`"0:stop"`, `"1:stop"`, …); `idsPerChain` reads each
 *   chain's `ids` back out of the append's `all`.
 *
 * Nothing that goes into an event changes, so every id is the one appending
 * each chain separately gives. An empty list throws: it has no registry.
 *
 * **Example** (Two chains that name their node alike)
 *
 * ```ts
 * import { DraftEventChain } from "causalog/store"
 * import { library } from "./library.js"
 *
 * const member = (name: string) =>
 *   DraftEventChain.make(library).add("member", { tag: "MemberRegistered", payload: { name }, backlinks: {} })
 *
 * export const merged = DraftEventChain.concat([member("Mary"), member("Ali")], { names: "indexed" })
 * export const names = merged.nodes.map((node) => node.name) // ["0:member", "1:member"]
 * ```
 */
const concatChains = <
	const Chains extends readonly AnyChain[],
	const Names extends ConcatNames = "keep",
>(
	chains: Chains & ConcatCheck<Chains, Names>,
	options?: { readonly names: Names }
): DraftEventChain<
	RegistryOf<Chains[number]>,
	ConcatDefined<Chains, Names>,
	{},
	AppendedOf<Chains[number]>
> => {
	const label = "DraftEventChain.concat"
	const list = chains as unknown as ReadonlyArray<
		DraftEventChain<AnyRegistry, DefinedNodes, RequiredInputs, string>
	>
	if (list.length === 0) throw new Error(`${label}: requires at least one chain`)
	const registry = list[0].registry
	const foreignIndex = list.findIndex((chain) => chain.registry !== registry)
	if (foreignIndex !== -1) {
		throw new Error(`${label}: chain #${foreignIndex} is built on a different registry than chain #0`)
	}
	const unsatisfiedIndex = list.findIndex((chain) => chain.required.length > 0)
	if (unsatisfiedIndex !== -1) {
		throw new Error(`${label}: chain #${unsatisfiedIndex} has unfilled input slots`)
	}
	const nodes =
		options?.names === "indexed"
			? list.flatMap((chain, index) => chain.nodes.map((node) => indexNode(index, node)))
			: list.flatMap((chain) => chain.nodes)
	// With "keep", one name in two chains is refused; "indexed" names never meet.
	if (options?.names !== "indexed") {
		const owners = new Map<string, number>()
		list.forEach((chain, index) => {
			for (const { name } of chain.defined) {
				const owner = owners.get(name)
				if (owner !== undefined) {
					throw new Error(
						`${label}: node name "${name}" is defined by chain #${owner} and chain #${index}`
					)
				}
				owners.set(name, index)
			}
		})
	}
	// The precise `Defined`/`Appended` were proved from the list's type by
	// `ConcatCheck`/`ConcatDefined`; a plain `ReadonlyArray` cannot recover
	// them, so the result is asserted to that type (through `unknown`:
	// `AnyRegistry` and `RegistryOf<…>` don't overlap enough, TS2352).
	return constructChain(
		registry,
		nodes,
		new Map(nodes.flatMap((node) => (node.name === null ? [] : [[node.name, node.tag]]))),
		new Map()
	) as unknown as DraftEventChain<
		RegistryOf<Chains[number]>,
		ConcatDefined<Chains, Names>,
		{},
		AppendedOf<Chains[number]>
	>
}

/**
 * Each chain's `ids`, read out of the `all` of appending
 * `concat(chains, { names: "indexed" })` (the same `chains`, in the same order).
 */
// `any` for the same invariance reason as `AnyChain` above.
const idsOfChains = <
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- see comment above
	C extends DraftEventChain<any, any, any, any>,
>(
	chains: ReadonlyArray<C>,
	ids: ReadonlyArray<string>
): ReadonlyArray<{
	readonly [K in keyof DefinedOf<C> & string]: EventId<DefinedOf<C>[K]>
}> => {
	const total = chains.reduce((n, chain) => n + chain.nodes.length, 0)
	if (total !== ids.length) {
		throw new Error(
			`DraftEventChain.idsPerChain: the chains hold ${total} events, the append returned ${ids.length} ids`
		)
	}
	// `Object.fromEntries` rebuilds a plain index-signature `Record<string,
	// string>`, never the mapped-type-over-the-generic-`C`'s-own-`Defined`
	// shape this function declares as its return — the same widening gap as
	// `withEntry` in EventRegistry.ts and `toDraftNode` above, here at the
	// function's own return rather than at a helper boundary.
	return chains.reduce<{
		readonly offset: number
		readonly out: ReadonlyArray<Record<string, string>>
	}>(
		(acc, chain) => ({
			offset: acc.offset + chain.nodes.length,
			out: [
				...acc.out,
				Object.fromEntries(
					chain.nodes.flatMap((node, k) =>
						node.name === null ? [] : [[node.name, ids[acc.offset + k]]]
					)
				),
			],
		}),
		{ offset: 0, out: [] }
		// eslint-disable-next-line @typescript-eslint/no-explicit-any -- see comment above
	).out as any
}

// ============================================================================
// Namespace — type helpers merged onto the DraftEventChain export
// ============================================================================

// eslint-disable-next-line @typescript-eslint/no-namespace -- companion namespace for type helpers
export namespace DraftEventChain {
	/**
	 * The shape of the Defined type-parameter: maps node name -> event tag.
	 *
	 * @since 0.1.0
	 * @public
	 */
	export type Defined = DefinedNodes

	/**
	 * The shape of the Required type-parameter: maps input-slot name -> event tag.
	 *
	 * @since 0.1.0
	 * @public
	 */
	export type Required = RequiredInputs

	/**
	 * Extract the Defined map from a DraftEventChain instance type.
	 *
	 * **Example** (The nodes a chain defines)
	 *
	 * ```ts
	 * import { DraftEventChain } from "causalog/store"
	 * import { library } from "./library.js"
	 *
	 * // A loan to a member the chain registers, of a book another chain must provide.
	 * const lend = DraftEventChain.make(library)
	 *   .add("member", { tag: "MemberRegistered", payload: { name: "Mary" }, backlinks: {} })
	 *   .add("loan", (ctx) => ({
	 *     tag: "BookLoaned",
	 *     payload: { day: "2026-12-14" },
	 *     backlinks: { book: ctx.input("book", "BookAdded"), member: ctx.refs.member },
	 *   }))
	 *
	 * export type Defined = DraftEventChain.InferDefined<typeof lend> // { member: "MemberRegistered"; loan: "BookLoaned" }
	 * ```
	 *
	 * @since 0.1.0
	 * @public
	 */
	export type InferDefined<T> = DefinedOf<T>

	/**
	 * Extract the Required map from a DraftEventChain instance type.
	 *
	 * **Example** (The slots a chain still needs filled)
	 *
	 * ```ts
	 * import { DraftEventChain } from "causalog/store"
	 * import { library } from "./library.js"
	 *
	 * // A loan to a member the chain registers, of a book another chain must provide.
	 * const lend = DraftEventChain.make(library)
	 *   .add("member", { tag: "MemberRegistered", payload: { name: "Mary" }, backlinks: {} })
	 *   .add("loan", (ctx) => ({
	 *     tag: "BookLoaned",
	 *     payload: { day: "2026-12-14" },
	 *     backlinks: { book: ctx.input("book", "BookAdded"), member: ctx.refs.member },
	 *   }))
	 *
	 * export type Required = DraftEventChain.InferRequired<typeof lend> // { book: "BookAdded" }
	 * ```
	 *
	 * @since 0.1.0
	 * @public
	 */
	export type InferRequired<T> = RequiredOf<T>

	/**
	 * The return type of append()'s ids for a given Defined map.
	 * Maps each node name to its resolved EventId.
	 *
	 * **Example** (The ids an append of the chain answers)
	 *
	 * ```ts
	 * import { DraftEventChain } from "causalog/store"
	 * import { library } from "./library.js"
	 *
	 * // A loan to a member the chain registers, of a book another chain must provide.
	 * const lend = DraftEventChain.make(library)
	 *   .add("member", { tag: "MemberRegistered", payload: { name: "Mary" }, backlinks: {} })
	 *   .add("loan", (ctx) => ({
	 *     tag: "BookLoaned",
	 *     payload: { day: "2026-12-14" },
	 *     backlinks: { book: ctx.input("book", "BookAdded"), member: ctx.refs.member },
	 *   }))
	 *
	 * // An id per named node, typed by its tag: `member` names a MemberRegistered, `loan` a BookLoaned.
	 * export type Ids = DraftEventChain.ExecutionResult<typeof lend>
	 * ```
	 *
	 * @since 0.1.0
	 * @public
	 */
	export type ExecutionResult<T> = {
		readonly [K in keyof InferDefined<T> & string]: EventId<InferDefined<T>[K]>
	}

	/**
	 * Extract the union of event tags added via append() from a DraftEventChain instance type.
	 *
	 * **Example** (The tags of a chain's anonymous nodes)
	 *
	 * ```ts
	 * import { DraftEventChain } from "causalog/store"
	 * import { library } from "./library.js"
	 *
	 * // An anonymous node: appended like any other, with no name and no `ids` entry.
	 * const registered = DraftEventChain.make(library).add({ tag: "MemberRegistered", payload: { name: "Ali" }, backlinks: {} })
	 *
	 * export type Appended = DraftEventChain.InferAppended<typeof registered> // "MemberRegistered"
	 * ```
	 *
	 * @since 0.1.0
	 * @public
	 */
	export type InferAppended<T> = AppendedOf<T>

	/**
	 * Concatenates satisfied chains into one, in list order, keeping their
	 * names (`names: "keep"`, the default) or renaming each chain's to
	 * `"<index>:<name>"` (`names: "indexed"`); see `concatChains`.
	 *
	 * **Example** (One append for several chains)
	 *
	 * ```ts
	 * import { DraftEventChain } from "causalog/store"
	 * import { library } from "./library.js"
	 *
	 * const book = DraftEventChain.make(library).add("book", {
	 *   tag: "BookAdded",
	 *   payload: { title: "Seeing Like a State", isbn: "978-0300078152" },
	 *   backlinks: {},
	 * })
	 * const member = DraftEventChain.make(library).add("member", { tag: "MemberRegistered", payload: { name: "Mary" }, backlinks: {} })
	 *
	 * // Distinct names are kept: the append's `ids` are `book` and `member`.
	 * export const both = DraftEventChain.concat([book, member])
	 * ```
	 *
	 * @since 0.1.0
	 * @public
	 */
	export const concat = concatChains

	/**
	 * Each chain's ids out of the `all` of an indexed `concat`'s append; see `idsOfChains`.
	 *
	 * **Example** (Each chain's ids out of one append)
	 *
	 * ```ts
	 * import { Effect } from "effect"
	 * import { EventStore } from "causalog"
	 * import { Memory } from "causalog/memory"
	 * import { DraftEventChain } from "causalog/store"
	 * import { library } from "./library.js"
	 *
	 * const members = ["Mary", "Ali"].map((name) =>
	 *   DraftEventChain.make(library).add("member", { tag: "MemberRegistered", payload: { name }, backlinks: {} })
	 * )
	 *
	 * export const perChain = Effect.gen(function* () {
	 *   const { all } = yield* (yield* EventStore.for(library)).append(DraftEventChain.concat(members, { names: "indexed" }))
	 *   return DraftEventChain.idsPerChain(members, all) // [{ member: <Mary's id> }, { member: <Ali's id> }]
	 * }).pipe(Effect.provide(Memory.layer(library)))
	 * ```
	 *
	 * @since 0.1.0
	 * @public
	 */
	export const idsPerChain = idsOfChains
}
