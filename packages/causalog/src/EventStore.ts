import { Context, Data, Effect, Layer, Option, Stream } from "effect"

import { EventTagMismatched, StoredPayloadUndecodable, StoreRegistryMismatched } from "./StoreErrors.js"

import type { Delivered, Position, PositionFromAnotherInstance, QueryBounds, SubscribeOptions } from "./Position.js"
import type { ChainResolutionFailure } from "./ChainResolution.js"
import type { DraftEventChain } from "./DraftEventChain.js"
import type { AnyRegistry } from "./EventRegistry.js"
import type { CaptureOptions, ReadContext } from "./ReadContext.js"
import type { StoreLayout } from "./Migrations.js"
import type { EventId } from "./GraphNode.js"
import type { StoredAt, StoredEvent, StoredEventSingle } from "./Event.js"
import type { FilterExpr, RegistryOfFilter, TagsOfFilter } from "./LineageEventFilter.js"
import type {
	BacklinkMigrationFailure,
	EventNotFound,
	StoreError,
	BacklinkTagInvalid,
	CausalParentMissing,
	ContextChanged,
	ReadFailure,
	StorageFailure,
} from "./StoreErrors.js"
import type { DateTime, Scope } from "effect"

/**
 * Result of appending events to the store.
 *
 * @template Reg - The event registry type
 * @template Defined - The defined node names (from DraftEventChain) or never for raw arrays
 *
 * **Determinism contract**: event IDs are content-addressed — the hash of each
 * event's canonical `(tag, payload, occurredAt, backlinks)`. Appending the same
 * chain to any store (Postgres, SQLite, memory) yields the *same* `ids` and
 * `all`. IDs are derived, not allocated.
 *
 * **Idempotence contract**: because an ID *is* the content, appending an event
 * that already exists is a no-op rather than an error. Every store skips such
 * events on write. `ids`/`all` therefore always describe the *whole* chain
 * — they are pure functions of the content and do not depend on what the store
 * already held. `appended` is the subset actually written by this call.
 *
 * Same ID means same content by construction, so a skipped event is not
 * "deduplicated" — it is *convergence*: two writers independently recording a
 * bit-identical fact arrive at the same event, which is the correct outcome.
 * Stores do not re-read and compare stored content on collision; a mismatch
 * there would mean the hash itself is broken.
 *
 * @since 0.1.0
 * @public
 */
export type AppendResult<
	Reg extends AnyRegistry,
	Defined extends Record<string, string> = Record<string, never>,
> = {
	/**
	 * The ids of the chain's named events, by the name given in the chain
	 * (only populated when appending a DraftEventChain).
	 */
	readonly ids: {
		readonly [K in keyof Defined & string]: EventId<Defined[K]>
	}
	/**
	 * All content-addressed event IDs in chain (topological) order, whether or
	 * not this call is what wrote them.
	 */
	readonly all: ReadonlyArray<EventId<keyof Reg["events"] & string>>
	/**
	 * The subset of `all` this call actually persisted, in chain order. IDs in
	 * `all` but absent here already existed in the store and were skipped.
	 * An empty array means the entire chain had already converged.
	 */
	readonly appended: ReadonlyArray<EventId<keyof Reg["events"] & string>>
	/**
	 * The store position after the chain: past *all* of its events — newly
	 * inserted and pre-existing alike. Reading it as "the store is at least
	 * this far along for this chain" holds regardless of how much converged.
	 * As a read's `from`, it reads what came after the chain.
	 */
	readonly position: Position
}


/**
 * Why a stored row could not be read: its tag is not in this build's registry
 * (`UNKNOWN_TAG`), it records a payload revision newer than the registry knows
 * (`NEWER_REVISION`, `evolution.md` §2 rule 2), or its payload does not decode
 * with the registry's schema (`PAYLOAD`). Every store reports these three the
 * same way. `READ` is the projector runtime's:
 * the event decodes, but a read its handler made (an ancestor's `fetch`) hit a
 * row that does not, so the event is skipped under its own sequence.
 *
 * @since 0.1.0
 * @public
 */
export type UndecodableReason = "UNKNOWN_TAG" | "NEWER_REVISION" | "PAYLOAD" | "READ"

/**
 * One stored row this build cannot read, reported per event instead of failing
 * the whole read.
 *
 * A read reports it only to a caller that asks (`QueryOptions.onUndecodable`,
 * `SubscribeOptions.onUndecodable`): the projector runtimes, which record it,
 * skip it and continue. Every other read (commands' requirement reads,
 * `getById`, a ghost `fetch`) still fails, with the named defect
 * {@link StoredPayloadUndecodable}: a requirement read over a history with a
 * hole could pass a requirement it should fail.
 *
 * @since 0.1.0
 * @public
 */
export class UndecodableEvent extends Data.TaggedClass("UndecodableEvent")<{
	readonly sequenceNumber: number
	readonly eventId: string
	readonly tag: string
	readonly reason: UndecodableReason
	readonly detail: string
}> {
	/** The named defect a read raises when its caller did not ask for per-event reports. */
	toDefect(): StoredPayloadUndecodable {
		return new StoredPayloadUndecodable({
			eventId: this.eventId,
			tag: this.tag,
			detail: `${this.reason} at sequence ${this.sequenceNumber}: ${this.detail}`,
		})
	}
}

/**
 * Called, in stream order, for each stored row the read cannot decode; the
 * row is then left out of the stream and the read continues. Without it the
 * read fails with {@link StoredPayloadUndecodable} (a defect).
 *
 * @since 0.1.0
 * @public
 */
export type OnUndecodable = (event: UndecodableEvent) => Effect.Effect<void>

/**
 * Options of `query`: its bounds, and what to do with a row that does not decode.
 *
 * @since 0.1.0
 * @public
 */
export interface QueryOptions extends QueryBounds {
	/** Report and skip rows that do not decode instead of failing the read. */
	readonly onUndecodable?: OnUndecodable
}

/**
 * A stored event as `queryEncoded` returns it: identity, timing,
 * the payload and backlinks exactly as stored (never decoded by the registry),
 * its ancestor closure and what the store recorded about holding it.
 *
 * The fields mean what the same-named fields of {@link StoredEventSingle}
 * mean, except: `encodedPayload` is the canonical JSON form the id was hashed
 * from, and `parents` is the record exactly as stored, the one the id was
 * hashed from. Backlinks added by `EventRegistry.addBacklink` are NOT derived
 * here, and a revised payload is NOT upcast: the reader decodes the part it
 * needs with its own (narrow) schema. Anything that transmits an existing
 * event to a peer or recomputes its id reads this form.
 *
 * @since 0.1.0
 * @experimental
 */
export interface EncodedEventNode<Tag extends string = string> {
	readonly id: EventId<Tag>
	readonly tag: Tag
	readonly encodedPayload: unknown
	readonly parents: Readonly<Record<string, string>>
	readonly occurredAt: DateTime.Utc
	readonly ancestors: ReadonlyArray<string>
	readonly stored: StoredAt
	/**
	 * The payload revision the writer encoded with (`docs/spec/event-id.md` §2),
	 * stored beside the event and outside its id's preimage; absent for an event
	 * stored before revisions were recorded.
	 */
	readonly rev?: number | undefined
}


/**
 * Derives one service from another a layer provides (v3's `Layer.project`):
 * the stores build `EventStore` once and expose `EventStoreReader` /
 * `EventStoreWriter` as views over the same instance.
 *
 * **Example** (A store's reader view, from the instance its layer builds)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { EventStore } from "causalog"
 * import { Memory } from "causalog/memory"
 * import { EventStoreReader } from "causalog/store"
 * import { projectLayer, readerOf } from "causalog/store/authoring"
 * import { library } from "./library.js"
 *
 * const readerLayer = projectLayer(Memory.layer(library), EventStore, EventStoreReader, readerOf)
 *
 * export const tags = Effect.map(Effect.service(EventStoreReader), (reader) => Object.keys(reader.registry.events)).pipe(
 *   Effect.provide(readerLayer)
 * ) // ["BookAdded", "MemberRegistered", "BookLoaned", "BookReturned"]
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const projectLayer = <A, E, R, I extends A, S, I2, S2>(
	self: Layer.Layer<A, E, R>,
	from: Context.Key<I, S>,
	to: Context.Key<I2, S2>,
	f: (service: S) => S2
): Layer.Layer<I2, E, R> =>
	Layer.flatMap(self, (context) => Layer.succeed(to, f(Context.get(context, from))))

/**
 * What `getById` answers: the stored event, and `aliasOf`, the id asked for,
 * when that id is an alias: a history rewrite replaced its event with this one
 * (`AliasTable`, `docs/architecture/evolution.md` §5). Absent when the store
 * holds the id itself.
 *
 * @since 0.1.0
 * @experimental
 */
export type Resolved<E> = E & { readonly aliasOf?: string | undefined }

/**
 * `getById` of a store typed by `Reg`: by id alone, or by id and the tag the
 * caller expects. An id a rewrite replaced answers the event that replaced
 * it, with `aliasOf` ({@link Resolved}).
 *
 * @since 0.1.0
 * @experimental
 */
export interface GetById<Reg extends AnyRegistry = AnyRegistry> {
	/** The stored event with this id, of any tag; fails {@link EventNotFound} when the store holds none. */
	(id: string): Effect.Effect<Resolved<StoredEvent<Reg>>, EventNotFound | ReadFailure>
	/**
	 * The stored event with this id, of tag `tag`; fails
	 * {@link EventNotFound} when the store holds none and
	 * {@link EventTagMismatched} when the event it holds has another tag.
	 */
	<T extends keyof Reg["events"] & string>(
		id: string,
		tag: T
	): Effect.Effect<
		Resolved<StoredEventSingle<Reg, T>>,
		EventNotFound | EventTagMismatched | ReadFailure
	>
}

/**
 * `findById` of a store typed by `Reg`: `getById` that answers an id the
 * store does not hold as `Option.none()` instead of failing. It is a lookup by
 * id (and in the alias table), never a scan; an id a rewrite replaced answers
 * the event that replaced it, with `aliasOf` ({@link Resolved}).
 *
 * @since 0.1.0
 * @experimental
 */
export interface FindById<Reg extends AnyRegistry = AnyRegistry> {
	/** The stored event with this id, of any tag, or `Option.none()` when the store holds none. */
	(id: string): Effect.Effect<Option.Option<Resolved<StoredEvent<Reg>>>, ReadFailure>
	/**
	 * The stored event with this id, of tag `tag`, or `Option.none()` when the
	 * store holds none; fails {@link EventTagMismatched} when the event it holds
	 * has another tag, as `getById` does.
	 */
	<T extends keyof Reg["events"] & string>(
		id: string,
		tag: T
	): Effect.Effect<Option.Option<Resolved<StoredEventSingle<Reg, T>>>, EventTagMismatched | ReadFailure>
}

/**
 * What `append` accepts: a chain whose input slots are all satisfied
 * (`Required` is `{}`). A chain with an unfilled slot is refused at the
 * argument, naming the slots.
 */
export type AppendableChain<
	Reg extends AnyRegistry,
	Defined extends Record<string, string>,
	Required extends Record<string, string>,
> = DraftEventChain<ChainRegistry<Reg>, Defined, Required> &
	([keyof Required] extends [never] ? unknown : { readonly unfilledInputSlots: keyof Required })

/**
 * The registry an appended chain is typed by: the store's, or, on a store
 * not typed by a registry (`yield* EventStore`), any: relating a chain of a
 * concrete registry to one of `AnyRegistry` is a structural check
 * that roughly doubles the program's type instantiations, and the store
 * refuses a tag it does not declare when it runs.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- see above
type ChainRegistry<Reg extends AnyRegistry> = AnyRegistry extends Reg ? any : Reg

/** Options of `append`. */
export interface AppendOptions<Reg extends AnyRegistry = AnyRegistry> {
	readonly validatedAgainst?: ReadContext<Reg>
	/**
	 * The command run's 32-byte seed (`docs/spec/event-id.md` §4.1): an
	 * occurrence tag's `$nonce` is derived from it, so a retry with the same
	 * seed appends the same ids. Drawn for this append when absent.
	 */
	readonly seed?: Uint8Array
}

/** What `append` can fail with. */
export type AppendError =
	| ContextChanged
	| PositionFromAnotherInstance
	| StoreError
	| ChainResolutionFailure
	| BacklinkMigrationFailure

/**
 * The registry a decoding read types its events by: the store's, or, on a
 * store not typed by a registry (`yield* EventStore`), the filter's.
 */
export type ReadRegistry<Reg extends AnyRegistry, F> = AnyRegistry extends Reg
	? RegistryOfFilter<F>
	: Reg

/**
 * The core store service, typed by the registry `Reg` the store was opened
 * with: every member's events, tags and filters are `Reg`'s, so no method
 * takes a registry type argument. `EventStore` provides it untyped
 * (`Reg` = {@link AnyRegistry}); `EventStore.for(registry)` gives the
 * same instance typed by `registry` (DR-03).
 *
 * @since 0.1.0
 * @experimental
 */
export interface EventStoreShape<Reg extends AnyRegistry = AnyRegistry> {
	/** The registry the store was opened with: it decodes every read, and the store refuses tags it does not declare. */
	readonly registry: Reg

	/**
	 * The store's layout: the version of its stored structure after its
	 * numbered migration steps, and its id format version. A store
	 * refuses to open a layout newer than its code (`StoreLayoutTooNew`).
	 */
	readonly layout: StoreLayout

	/**
	 * Appends a chain whose input slots are all satisfied (`Required` is
	 * `{}`; otherwise the call does not compile), all or nothing.
	 *
	 * Ids are content addresses ({@link AppendResult}): an event the store
	 * already holds is skipped, not written again. With `validatedAgainst`,
	 * fails {@link ContextChanged} when an event a pinned filter of
	 * that context matches was stored after the context's position, and
	 * {@link PositionFromAnotherInstance} when another store instance
	 * captured the context. Every backlink names a stored event or an
	 * earlier event of the chain ({@link CausalParentMissing}) of a tag the
	 * registry declares for that key ({@link BacklinkTagInvalid}).
	 */
	readonly append: <Defined extends Record<string, string>, Required extends Record<string, string>>(
		chain: AppendableChain<Reg, Defined, Required>,
		options?: AppendOptions<Reg>
	) => Effect.Effect<AppendResult<Reg, Defined>, AppendError>

	/**
	 * Matching events as they are held: the backlog, then arrivals.
	 *
	 * Delivers new events only; a rewrite of an event already held (sync
	 * bookkeeping) is never delivered. It attaches before returning, so a
	 * write after this resolves is delivered however late the stream is
	 * first pulled, and the backlog/tail seam neither drops nor repeats an
	 * event. The backlog puts parents before children; arrivals come in
	 * arrival order. See `SubscribeOptions` and `Delivered` for `from`,
	 * `until` and the cursor contract.
	 */
	readonly subscribe: <F extends FilterExpr<Reg>>(
		filter: F,
		options?: SubscribeOptions
	) => Effect.Effect<
		Stream.Stream<Delivered<StoredEvent<ReadRegistry<Reg, F>, TagsOfFilter<F>>>, ReadFailure>,
		ReadFailure,
		Scope.Scope
	>

	/** One stored event by id, optionally of an expected tag ({@link GetById}). */
	readonly getById: GetById<Reg>

	/** One stored event by id, or `Option.none()` when the store holds none ({@link FindById}). */
	readonly findById: FindById<Reg>

	/**
	 * A snapshot for a command: the store's current position (`at`, issued
	 * by this store) and, per named filter, the matching events up to and
	 * including `at`. Each stream reads the snapshot however late it is
	 * consumed, and each can be consumed on its own.
	 *
	 * Passed to `append` as `validatedAgainst`, it makes the append fail
	 * when an event one of its filters matches was stored after `at`. A
	 * read named in `options.advisory` is read like any other but left out
	 * of that check ({@link CaptureOptions}).
	 */
	readonly captureContext: <const F extends Record<string, FilterExpr<Reg>>>(
		filters: F,
		options?: CaptureOptions<F>
	) => Effect.Effect<ReadContext<Reg, F>, ReadFailure, never>

	/**
	 * The stored events a filter expression matches, in the store's order,
	 * within the options' bounds when given (after `from`, up to and
	 * including `upTo`); a bound another store instance issued fails
	 * {@link PositionFromAnotherInstance}, which a read without bounds cannot
	 * fail: its error carries it only when its options may hold a bound.
	 *
	 * A `Stream` that reads the store each time it runs: built once, it can
	 * be run again and then answers what the store holds by then. Decoded by
	 * the registry (added backlinks derived, revised payloads upcast): a
	 * stored event that does not decode fails the read (the defect
	 * {@link StoredPayloadUndecodable}) unless `onUndecodable` is given, which
	 * is told of it instead and the read goes on. `queryEncoded` reads the
	 * same events as stored, decoding none.
	 */
	readonly query: <
		F extends FilterExpr<Reg>,
		From extends Position | undefined = undefined,
		UpTo extends Position | undefined = undefined,
	>(
		filter: F,
		options?: QueryOptions & { readonly from?: From; readonly upTo?: UpTo }
	) => Stream.Stream<
		StoredEvent<ReadRegistry<Reg, F>, TagsOfFilter<F>>,
		// PositionFromAnotherInstance only when the options may hold a bound.
		ReadFailure | ([Exclude<From | UpTo, undefined>] extends [never] ? never : PositionFromAnotherInstance)
	>

	/**
	 * The events `query` would read, each as stored ({@link EncodedEventNode}):
	 * nothing is decoded, so a caller decodes only the part it needs, and
	 * nothing is undecodable. A `Stream` that reads the store each time it runs.
	 */
	readonly queryEncoded: <
		F extends FilterExpr<Reg>,
		From extends Position | undefined = undefined,
		UpTo extends Position | undefined = undefined,
	>(
		filter: F,
		options?: QueryBounds & { readonly from?: From; readonly upTo?: UpTo }
	) => Stream.Stream<
		EncodedEventNode<TagsOfFilter<F>>,
		StorageFailure | ([Exclude<From | UpTo, undefined>] extends [never] ? never : PositionFromAnotherInstance)
	>

	/**
	 * How many events `query` would return for the same filter and
	 * bounds, without reading or decoding them.
	 */
	readonly count: <
		F extends FilterExpr<Reg>,
		From extends Position | undefined = undefined,
		UpTo extends Position | undefined = undefined,
	>(
		filter: F,
		options?: QueryBounds & { readonly from?: From; readonly upTo?: UpTo }
	) => Effect.Effect<
		number,
		StorageFailure | ([Exclude<From | UpTo, undefined>] extends [never] ? never : PositionFromAnotherInstance)
	>
}

/** The members of {@link EventStoreShape} a reader sees: reads and subscriptions. */
export type EventStoreReaderShape<Reg extends AnyRegistry = AnyRegistry> = Pick<
	EventStoreShape<Reg>,
	(typeof readerMembers)[number]
>

/** The members of {@link EventStoreShape} a writer sees: append. */
export type EventStoreWriterShape<Reg extends AnyRegistry = AnyRegistry> = Pick<
	EventStoreShape<Reg>,
	(typeof writerMembers)[number]
>

/**
 * Whether a store opened with `opened` may be typed by `registry`: every
 * event `registry` declares, the store declares with the same definition (so
 * it decodes those tags as `registry` would). `registry` may be the store's
 * own, an `{ events }` view of it, or a module the store's registry merges.
 */
const declaresAll = (opened: AnyRegistry, registry: AnyRegistry): boolean =>
	opened === registry ||
	opened.events === registry.events ||
	Object.keys(registry.events).every((tag) => opened.events[tag] === registry.events[tag])

/**
 * The store a key provides, typed by `registry`: the same instance, after
 * checking that the store declares every event of `registry` with the same
 * definition ({@link declaresAll}). Otherwise it is a defect
 * ({@link StoreRegistryMismatched}): the typed store's reads would not be what
 * its types say.
 */
const typedBy = <Id, S extends { readonly registry: AnyRegistry }, Typed>(
	key: Context.Key<Id, S>,
	registry: AnyRegistry
): Effect.Effect<Typed, never, Id> =>
	Effect.flatMap(key, (store: S) =>
		declaresAll(store.registry, registry)
			? // The check above is what makes this sound: the types cannot see
				// that the store's registry declares `registry`'s events.
				Effect.succeed(store as unknown as Typed)
			: Effect.die(new StoreRegistryMismatched({ service: key.key }))
	)

/**
 * The core store service: what every store implements. A store's layer
 * provides it with its reader and writer views and with each capability the
 * store implements (`Sequenced`, `Prunable`: `StoreCapabilities.ts`), so a
 * program that needs a capability a store does not have fails to compile
 * against that store's layer instead of failing when it runs.
 * The sync members are on the sync ports (`SyncQueue`, `SyncInbox`,
 * `SyncStatus`: `SyncPorts.ts`), which a store's layer provides beside it.
 *
 * `yield* EventStore` gives the store untyped by its registry;
 * `yield* EventStore.for(registry)` gives it typed by `registry`, so
 * `store.getById(id, "BookAdded")` and `store.append(chain)` infer from the
 * store (DR-03).
 *
 * @since 0.1.0
 * @public
 */
export class EventStore extends Context.Service<EventStore, EventStoreShape>()("causalog/EventStore") {
	/** The store, typed by the registry it was opened with ({@link EventStoreShape}). */
	static for<Reg extends AnyRegistry>(
		registry: Reg
	): Effect.Effect<EventStoreShape<Reg>, never, EventStore> {
		return typedBy(EventStore, registry)
	}
}

/** Every member of {@link EventStore}: what a store layer puts in the core service. */
const coreMembers = [
	"registry",
	"layout",
	"append",
	"subscribe",
	"getById",
	"findById",
	"captureContext",
	"query",
	"queryEncoded",
	"count",
] as const satisfies ReadonlyArray<keyof EventStoreShape>

/**
 * The members of {@link EventStore} a reader sees: reads and subscriptions. {@link EventStoreReader}'s shape is exactly this pick.
 */
const readerMembers = [
	"registry",
	"subscribe",
	"getById",
	"findById",
	"captureContext",
	"query",
	"queryEncoded",
	"count",
] as const satisfies ReadonlyArray<keyof EventStoreShape>

/**
 * The members of {@link EventStore} a writer sees: append. {@link EventStoreWriter}'s shape is exactly this pick.
 */
const writerMembers = [
	"registry",
	"append",
] as const satisfies ReadonlyArray<keyof EventStoreShape>

/**
 * Read-only view of the EventStore: a `Pick` of its members.
 * Use this for consumers that only need to query/subscribe (e.g. projectors).
 * Each store's layer provides it from the same instance as `EventStore` (B9).
 *
 * @since 0.1.0
 * @public
 */
export class EventStoreReader extends Context.Service<EventStoreReader, EventStoreReaderShape>()(
	"causalog/EventStoreReader"
) {
	/** The reader view, typed by the registry the store was opened with. */
	static for<Reg extends AnyRegistry>(
		registry: Reg
	): Effect.Effect<EventStoreReaderShape<Reg>, never, EventStoreReader> {
		return typedBy(EventStoreReader, registry)
	}
}

/**
 * Write-only view of the EventStore: a `Pick` of its members.
 * Use this for consumers that only need to append events (e.g. command handlers).
 * Each store's layer provides it from the same instance as `EventStore` (B9).
 *
 * @since 0.1.0
 * @public
 */
export class EventStoreWriter extends Context.Service<EventStoreWriter, EventStoreWriterShape>()(
	"causalog/EventStoreWriter"
) {
	/** The writer view, typed by the registry the store was opened with. */
	static for<Reg extends AnyRegistry>(
		registry: Reg
	): Effect.Effect<EventStoreWriterShape<Reg>, never, EventStoreWriter> {
		return typedBy(EventStoreWriter, registry)
	}
}

/** The named members of `store` that it defines (an optional member it leaves out stays out). */
export const pickMembers = <S extends object, K extends keyof S>(
	store: S,
	keys: ReadonlyArray<K>
): Pick<S, K> => {
	const view: Partial<Pick<S, K>> = {}
	for (const key of keys) {
		if (store[key] !== undefined) view[key] = store[key]
	}
	return view as Pick<S, K>
}

/** The core service of a store instance: its {@link coreMembers}, the same functions. */
export const coreOf = (store: EventStore["Service"]): EventStore["Service"] =>
	pickMembers(store, coreMembers)

/**
 * The reader view of a store instance: its {@link readerMembers}, the same functions.
 *
 * **Example** (The reader view of a store instance)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { EventStore } from "causalog"
 * import { Memory } from "causalog/memory"
 * import { readerOf } from "causalog/store/authoring"
 * import { library } from "./library.js"
 *
 * export const writes = Effect.map(Effect.service(EventStore), (store) => "append" in readerOf(store)).pipe(
 *   Effect.provide(Memory.layer(library))
 * ) // false: the same functions, without `append`
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const readerOf = (store: EventStore["Service"]): EventStoreReader["Service"] =>
	pickMembers(store, readerMembers)

/**
 * The writer view of a store instance: its {@link writerMembers}, the same functions.
 *
 * **Example** (The writer view of a store instance)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { EventStore } from "causalog"
 * import { Memory } from "causalog/memory"
 * import { writerOf } from "causalog/store/authoring"
 * import { library } from "./library.js"
 *
 * export const members = Effect.map(Effect.service(EventStore), (store) => Object.keys(writerOf(store))).pipe(
 *   Effect.provide(Memory.layer(library))
 * ) // ["registry", "append"]
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const writerOf = (store: EventStore["Service"]): EventStoreWriter["Service"] =>
	pickMembers(store, writerMembers)

/**
 * `getById` with the optional expected tag, over a store's by-id lookup:
 * each store implements the lookup, and this adds the tag check every store
 * shares. With `resolve` (the store's `AliasTable.resolve`), an id the store
 * does not hold is looked up again as the id it is an alias of, and the
 * answer carries `aliasOf`.
 */
export const getByIdWithTag = (
	lookup: (
		id: string
	) => Effect.Effect<
		StoredEvent<AnyRegistry, string>,
		EventNotFound | ReadFailure
	>,
	resolve?: (id: string) => Effect.Effect<Option.Option<string>, StorageFailure>
): GetById => {
	const read =
		resolve === undefined
			? lookup
			: (id: string): Effect.Effect<Resolved<StoredEvent<AnyRegistry, string>>, EventNotFound | ReadFailure> =>
					Effect.catchTag(lookup(id), "EventNotFound", (notFound) =>
						Effect.flatMap(resolve(id), (target) =>
							Option.isNone(target)
								? Effect.fail(notFound)
								: Effect.map(lookup(target.value), (node) => ({ ...node, aliasOf: id }))
						)
					)
	return ((id: string, tag?: string) =>
		tag === undefined
			? read(id)
			: Effect.flatMap(read(id), (node) =>
					node.tag === tag
						? Effect.succeed(node)
						: Effect.fail(new EventTagMismatched({ id, expectedTag: tag, actualTag: node.tag }))
				).pipe(
					Effect.withSpan("causalog.getByIdAndTag", {
						attributes: { "eventstore.event_id": id, "eventstore.expected_tag": tag },
					})
				)) as GetById
}

/**
 * @internal. `findById` over a store's `getById`: the same lookup by id
 * (and in the alias table), with an id the store does not hold answered as
 * `Option.none()`; a wrong tag fails as `getById` fails. Typed by the
 * registry `getById` is typed by.
 */
export const findByIdOf = <Reg extends AnyRegistry = AnyRegistry>(getById: GetById<Reg>): FindById<Reg> =>
	((id: string, tag?: string) =>
		(tag === undefined ? getById(id) : getById(id, tag)).pipe(
			Effect.map(Option.some),
			Effect.catchTag("EventNotFound", () => Effect.succeed(Option.none()))
		)) as FindById<Reg>

/**
 * @internal. A store's `query` and `queryEncoded` over its decoding read
 * `(filter, bounds, options)` and its stored-form read `(filter, bounds)`,
 * each an Effect of a Stream: each member is a `Stream` that runs the read
 * when it runs, so every run reads the store again. TS limitation: the
 * stores' reads are taken loosely and the results cast to the members' types.
 */
export const queryOf = (
	decoded: (filter: never, bounds?: never, options?: never) => Effect.Effect<Stream.Stream<unknown, unknown>, unknown>,
	encoded: (filter: never, bounds?: never) => Effect.Effect<Stream.Stream<unknown, unknown>, unknown>
): Pick<EventStore["Service"], "query" | "queryEncoded"> => ({
	query: ((filter: never, options?: QueryOptions) =>
		Stream.unwrap(decoded(filter, options as never, options as never))) as EventStore["Service"]["query"],
	queryEncoded: ((filter: never, options?: QueryBounds) =>
		Stream.unwrap(encoded(filter, options as never))) as EventStore["Service"]["queryEncoded"],
})
