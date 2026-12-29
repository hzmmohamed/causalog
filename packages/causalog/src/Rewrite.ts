/**
 * History rewrites (`docs/architecture/evolution.md` §5, DR-24): a new
 * history and its id map, planned from a store, applied to an empty copy and
 * verified there, then swapped into the store, whose alias table keeps every
 * old id resolvable (`AliasTable`; `getById(old)` answers the new event with
 * `aliasOf: old`).
 *
 * Ids are content addresses, and a backlink names its parent's id, so a
 * changed event changes its id and the id of every descendant. A rewrite is
 * therefore:
 *
 * - {@link transform}: a pure function from a decoded event of some tags to
 *   its new payload and backlinks, or `undefined` (unchanged);
 * - {@link plan}: the whole history in the store's order (parents first), each
 *   event as the transform leaves it, with its backlinks renamed to its
 *   parents' new ids, re-hashed; and the id map `old → new` of every event
 *   whose id changed: the changed ones and every descendant, whose own
 *   content may be untouched;
 * - {@link apply}: the planned events into an empty store, through
 *   `insertReplicatedEvent`, which re-hashes each one and checks its parents;
 * - {@link swap}: the verified plan into the store itself, in place, with its
 *   aliases and a record of the rewrite (its id, its transform's name, when);
 *   each new event keeps the sync state of the event it replaces, so a
 *   device's pending events are pushed under their new ids;
 * - {@link follow}: on a device without the transform, the plan that follows
 *   the hub's id map: the hub's events for the ids it changed, and the
 *   device's own events below them re-hashed with renamed backlinks;
 * - {@link verify}: every event of the copy re-hashes to its id and is one
 *   the plan holds (none missing, none extra), and the query law: for each
 *   query and parameters given, the answer over the copy, with the parameters
 *   mapped through the id map, equals the answer over the original mapped
 *   through the id map. It holds for queries that do not read what the
 *   transform changed; the first query and parameters where it does not hold
 *   fail {@link RewriteAnswerChanged}.
 *
 * Deterministic: planning the same store with the same transform and rewrite
 * key gives the same events and ids. A transform that introduces salts or
 * nonces takes them from its context ({@link TransformContext}), derived as
 * `docs/spec/event-id.md` §4.1 says from the seed
 * `HMAC-SHA256(rewriteKey, oldEventId)`, never at random.
 *
 *     const fix = Rewrite.transform("DropNoteAuthor", {
 *       registry,
 *       tags: ["NoteWritten"],
 *       map: ({ backlinks: { by: _, ...rest } }) => ({ backlinks: rest }),
 *     })
 *     const plan = yield* Rewrite.plan(original, fix)
 *     yield* Rewrite.apply(plan, copy)
 *     yield* Rewrite.verify(original, copy, plan, { queries: [Rewrite.check(NotesOf, [{ project }])] })
 *     yield* Rewrite.swap(original, plan)
 *
 * A store is passed as the context its layer builds (`Layer.build(Memory.layer(registry))`).
 *
 * @module
 *
 * @since 0.1.0
 * @public
 */
import { hmac } from "@noble/hashes/hmac.js"
import { sha256 } from "@noble/hashes/sha2.js"
import { Clock, Context, DateTime, Effect, Schema, Stream } from "effect"

import { AliasTable } from "./AliasTable.js"
import type { SwapResult } from "./AliasTable.js"

import type { StoredEvent } from "./Event.js"
import {
	canonicalStringify,
	deriveOccurrenceNonce,
	derivePersonalSalt,
	hashEvent,
	normalizePayload,
	PayloadNotCanonical,
} from "./EventHash.js"
import type { AnyRegistry } from "./EventRegistry.js"
import { EventStoreReader } from "./EventStore.js"
import { tag as tagFilter } from "./Filter.js"
import type { InputInvalid } from "./InputInvalid.js"
import type { PositionFromAnotherInstance } from "./Position.js"
import type { QueryBoundExceeded } from "./Query.js"
import { run as runQuery } from "./Queries.js"
import type { Query } from "./Query.js"
import type { ReplicatedEventRefused } from "./Replication.js"
import type { ReadFailure, StorageFailure } from "./StoreErrors.js"
import { SyncInbox } from "./SyncPorts.js"
import { makeUuid7 } from "./Uuid7.js"
import type { FetchEventResponse } from "./SyncPorts.js"

// ============================================================================
// Errors
// ============================================================================

/**
 * A transform failed on an event: it threw, it asked for a derived salt or
 * nonce and the plan was given no `rewriteKey`, or its new payload does not
 * encode with the tag's schema or has no canonical form.
 *
 * @since 0.1.0
 * @public
 */
export class RewriteTransformInvalid extends Schema.TaggedError<RewriteTransformInvalid>()("RewriteTransformInvalid", {
	transform: Schema.String,
	eventId: Schema.String,
	detail: Schema.String,
}) {
	get message() {
		return `Rewrite ${this.transform}: the new payload of event ${this.eventId} is invalid: ${this.detail}`
	}
}

/**
 * `apply`'s target already holds events: a rewrite is applied to an empty copy.
 *
 * @since 0.1.0
 * @public
 */
export class RewriteTargetNotEmpty extends Schema.TaggedError<RewriteTargetNotEmpty>()("RewriteTargetNotEmpty", {
	events: Schema.Number,
}) {
	get message() {
		return `Rewrite: the target store holds ${this.events} events; a rewrite is applied to an empty store`
	}
}

/**
 * The rewritten store is not the plan's history: an event of the plan it does
 * not hold (`missing`), one it holds that the plan does not (`unexpected`), or
 * one whose content does not hash to its id (`hash`).
 *
 * @since 0.1.0
 * @public
 */
export class RewriteEventsMismatched extends Schema.TaggedError<RewriteEventsMismatched>()("RewriteEventsMismatched", {
	id: Schema.String,
	reason: Schema.Literals(["missing", "unexpected", "hash"]),
	detail: Schema.String,
}) {
	get message() {
		return `Rewrite: event ${this.id} of the rewritten store: ${this.reason} (${this.detail})`
	}
}

/**
 * The query law does not hold: the first query and parameters whose answer
 * over the rewritten store differs from the answer over the original mapped
 * through the id map. `params` are the original's; each answer is its
 * comparison form ({@link comparable}) as JSON.
 *
 * @since 0.1.0
 * @public
 */
export class RewriteAnswerChanged extends Schema.TaggedError<RewriteAnswerChanged>()("RewriteAnswerChanged", {
	query: Schema.String,
	params: Schema.String,
	original: Schema.String,
	rewritten: Schema.String,
}) {
	get message() {
		return `Rewrite: query ${this.query} with ${this.params} answers ${this.rewritten} over the rewritten store, ${this.original} over the original (mapped)`
	}
}

// ============================================================================
// Transforms
// ============================================================================

/**
 * What a transform's `map` may use besides the event: derived salts and nonces (`docs/spec/event-id.md` §4.1).
 *
 * @since 0.1.0
 * @public
 */
export interface TransformContext {
	/**
	 * The 16-byte salt of a personal field at `fieldPath` (a JSON Pointer into
	 * the encoded payload): `derivePersonalSalt(seed, tag, fieldPath, 0)`, with
	 * `seed = HMAC-SHA256(rewriteKey, oldEventId)`.
	 */
	readonly salt: (fieldPath: string) => Uint8Array
	/** The occurrence nonce (`$nonce`): `deriveOccurrenceNonce(seed, tag, 0)`, with the same seed. */
	readonly nonce: () => string
}

/**
 * An event's new content. `payload` is decoded (the tag's current shape) and
 * encoded with the tag's schema at its latest revision; absent, the stored
 * payload and revision are kept as they are. `backlinks` replace the stored
 * backlinks whole and name the parents' **old** ids (the plan renames them);
 * absent, the stored backlinks are kept.
 *
 * @since 0.1.0
 * @public
 */
export interface Change<Payload> {
	readonly payload?: Payload
	readonly backlinks?: Readonly<Record<string, string>>
}

/**
 * A named transform of the events of some tags ({@link transform}).
 *
 * @since 0.1.0
 * @public
 */
export interface Transform<Reg extends AnyRegistry = AnyRegistry, Tag extends string = string> {
	readonly _tag: "RewriteTransform"
	/** Recorded with the rewrite (the store's layout record) and in its errors. */
	readonly name: string
	readonly registry: Reg
	readonly tags: ReadonlyArray<Tag>
	/** The event's new content, or `undefined` when it is unchanged. Pure. */
	readonly map: (
		event: StoredEvent<Reg, Tag & keyof Reg["events"] & string>,
		context: TransformContext
	) => Change<StoredEvent<Reg, Tag & keyof Reg["events"] & string>["payload"]> | undefined
}

/**
 * A named transform: `map` sees each stored event of `tags`, decoded by
 * `registry` (parents by their old ids), and returns its new content, or
 * `undefined` to leave it as it is. Events of other tags are rewritten only
 * when a parent's id changed.
 *
 * **Example** (Writing every ISBN without hyphens)
 *
 * ```ts
 * import { Rewrite } from "causalog"
 * import { library } from "./library.js"
 *
 * // Pure: the new payload of a `BookAdded`; its loans are rewritten too, since the book's id changes.
 * const withoutHyphens = Rewrite.transform("IsbnWithoutHyphens", {
 *   registry: library,
 *   tags: ["BookAdded"],
 *   map: (book) =>
 *     book.payload.isbn.includes("-")
 *       ? { payload: { ...book.payload, isbn: book.payload.isbn.replaceAll("-", "") } }
 *       : undefined,
 * })
 *
 * console.log(withoutHyphens.name, withoutHyphens.tags) // IsbnWithoutHyphens [ 'BookAdded' ]
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const transform = <Reg extends AnyRegistry, const Tag extends keyof Reg["events"] & string>(
	name: string,
	options: {
		readonly registry: Reg
		readonly tags: ReadonlyArray<Tag>
		readonly map: Transform<Reg, Tag>["map"]
	}
): Transform<Reg, Tag> => ({ _tag: "RewriteTransform", name, ...options })

// ============================================================================
// Plans
// ============================================================================

/**
 * A rewrite's new history and its id map ({@link plan}).
 *
 * @since 0.1.0
 * @public
 */
export interface RewritePlan {
	/** The transform's name. */
	readonly transform: string
	/** The whole new history in the original store's order (parents first), as `insertReplicatedEvent` takes it. */
	readonly events: ReadonlyArray<FetchEventResponse>
	/** `old → new` for every event whose id changed: the changed ones and their descendants. */
	readonly aliases: ReadonlyMap<string, string>
	/** How many events the transform itself changed (the rest of `aliases` are descendants). */
	readonly changed: number
}

/**
 * Options of {@link plan}.
 *
 * @since 0.1.0
 * @public
 */
export interface PlanOptions {
	/** The secret the transform's derived salts and nonces come from (`docs/spec/event-id.md` §4.1). */
	readonly rewriteKey?: Uint8Array
}

const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s)

/** Every stored event of the registry's tags, as stored, in the store's order. */
const readAll = (store: EventStoreReader["Service"]) => {
	const registry = store.registry
	return Stream.runCollect(store.queryEncoded(tagFilter(registry, ...Object.keys(registry.events))))
}

const sameBacklinks = (a: Readonly<Record<string, string>>, b: Readonly<Record<string, string>>): boolean =>
	canonicalStringify(a) === canonicalStringify(b)

/**
 * The rewrite of the store's history by `transform` (see the module comment):
 * reads every event of the store's registry's tags in the store's order, so
 * parents before children, and plans each one. Reads `original` only.
 *
 * Events of tags the store's registry does not declare are not read, so not
 * planned.
 *
 * **Example** (Planning a rewrite of a store's books)
 *
 * ```ts
 * import { Effect, Layer } from "effect"
 * import { Actor, Rewrite } from "causalog"
 * import { Memory } from "causalog/memory"
 * import { footprintSetup, library } from "./library.js"
 *
 * const withoutHyphens = Rewrite.transform("IsbnWithoutHyphens", {
 *   registry: library,
 *   tags: ["BookAdded"],
 *   map: (book) => ({ payload: { ...book.payload, isbn: book.payload.isbn.replaceAll("-", "") } }),
 * })
 *
 * const program = Effect.scoped(
 *   Effect.gen(function* () {
 *     const original = yield* Layer.build(Memory.layer(library))
 *     // The guide's setup: a book, a member, and a loan of the book.
 *     yield* footprintSetup.pipe(Actor.provide(Actor.test()), Effect.provide(original))
 *     const plan = yield* Rewrite.plan(original, withoutHyphens)
 *     console.log(plan.changed, plan.aliases.size) // 1 2: the book changed, and its loan's id with it
 *   })
 * )
 *
 * Effect.runPromise(program)
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const plan = <Reg extends AnyRegistry, Tag extends string>(
	original: Context.Context<EventStoreReader>,
	rewrite: Transform<Reg, Tag>,
	options: PlanOptions = {}
): Effect.Effect<RewritePlan, ReadFailure | RewriteTransformInvalid> =>
	Effect.gen(function* () {
		const store = Context.get(original, EventStoreReader)
		const registry = store.registry
		const nodes = yield* readAll(store)
		const decoded = new Map<string, StoredEvent<AnyRegistry, string>>()
		if (rewrite.tags.length > 0) {
			const events = yield* Stream.runCollect(store.query(tagFilter(registry, ...(rewrite.tags as ReadonlyArray<string>))))
			for (const event of events) decoded.set(event.id, event)
		}
		const aliases = new Map<string, string>()
		const events: Array<FetchEventResponse> = []
		const planned = new Set<string>()
		let changed = 0
		for (const node of nodes) {
			const oldId = node.id as string
			let payload = node.encodedPayload
			let rev = node.rev
			let backlinks: Readonly<Record<string, string>> = node.parents
			const event = decoded.get(oldId)
			if (event !== undefined) {
				const seed = () => {
					if (options.rewriteKey === undefined) {
						throw new RewriteTransformInvalid({
							transform: rewrite.name,
							eventId: oldId,
							detail: "it needs a derived salt or nonce, and the plan was given no rewriteKey",
						})
					}
					return hmac(sha256, options.rewriteKey, utf8(oldId))
				}
				const context: TransformContext = {
					salt: (fieldPath) => derivePersonalSalt(seed(), node.tag, fieldPath, 0),
					nonce: () => deriveOccurrenceNonce(seed(), node.tag, 0),
				}
				const change = yield* Effect.try({
					try: () => rewrite.map(event as never, context),
					catch: (e) =>
						e instanceof RewriteTransformInvalid
							? e
							: new RewriteTransformInvalid({ transform: rewrite.name, eventId: oldId, detail: String(e) }),
				})
				if (change !== undefined) {
					if (change.payload !== undefined) {
						const definition = registry.events[node.tag]!
						const schema = (definition.currentPayload ?? definition.payload) as Schema.Codec<unknown, unknown>
						payload = yield* Effect.try({
							try: () => normalizePayload(Schema.encodeUnknownSync(schema)(change.payload)),
							catch: (e) =>
								new RewriteTransformInvalid({
									transform: rewrite.name,
									eventId: oldId,
									detail: e instanceof PayloadNotCanonical ? `${e.reason} at ${e.path}` : String(e),
								}),
						})
						rev = definition.revision ?? 0
					}
					if (change.backlinks !== undefined) backlinks = change.backlinks
					if (canonicalStringify(payload) !== canonicalStringify(node.encodedPayload) || !sameBacklinks(backlinks, node.parents)) {
						changed++
					}
				}
			}
			const renamed = Object.fromEntries(
				Object.entries(backlinks).map(([key, parent]) => [key, aliases.get(parent) ?? parent])
			)
			const id: string = hashEvent({ tag: node.tag, payload, occurredAt: node.occurredAt, backlinks: renamed })
			if (id !== oldId) aliases.set(oldId, id)
			// Two old events that become one: the new history holds it once.
			if (planned.has(id)) continue
			planned.add(id)
			events.push({
				id,
				tag: node.tag,
				payload,
				occurredAt: node.occurredAt,
				persistedAt: node.stored.persistedAt,
				backlinks: renamed,
				...(rev === undefined ? {} : { rev }),
			} as FetchEventResponse)
		}
		return { transform: rewrite.name, events, aliases, changed }
	}).pipe(Effect.withSpan("Rewrite.plan", { attributes: { "rewrite.transform": rewrite.name } }))

/**
 * Writes the plan's events into `target`, which must be empty, parents first,
 * through its `insertReplicatedEvent`: each event is re-hashed and its
 * parents checked as for any event received from a peer. Returns how many it
 * wrote.
 *
 * **Example** (Applying a plan to an empty copy)
 *
 * ```ts
 * import { Effect, Layer } from "effect"
 * import { Actor, Rewrite } from "causalog"
 * import { Memory } from "causalog/memory"
 * import { footprintSetup, library } from "./library.js"
 *
 * const withoutHyphens = Rewrite.transform("IsbnWithoutHyphens", {
 *   registry: library,
 *   tags: ["BookAdded"],
 *   map: (book) => ({ payload: { ...book.payload, isbn: book.payload.isbn.replaceAll("-", "") } }),
 * })
 *
 * const program = Effect.scoped(
 *   Effect.gen(function* () {
 *     const original = yield* Layer.build(Memory.layer(library))
 *     // The guide's setup: a book, a member, and a loan of the book.
 *     yield* footprintSetup.pipe(Actor.provide(Actor.test()), Effect.provide(original))
 *     const plan = yield* Rewrite.plan(original, withoutHyphens)
 *     const copy = yield* Layer.build(Memory.layer(library))
 *     console.log(yield* Rewrite.apply(plan, copy)) // 3: the book, the member and the loan
 *   })
 * )
 *
 * Effect.runPromise(program)
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const apply = (
	rewrite: RewritePlan,
	target: Context.Context<EventStoreReader | SyncInbox>
): Effect.Effect<number, StorageFailure | ReplicatedEventRefused | RewriteTargetNotEmpty> =>
	Effect.gen(function* () {
		const store = Context.get(target, EventStoreReader)
		const inbox = Context.get(target, SyncInbox)
		const held = yield* store.count(tagFilter(store.registry, ...Object.keys(store.registry.events)))
		if (held > 0) return yield* new RewriteTargetNotEmpty({ events: held })
		for (const event of rewrite.events) yield* inbox.insertReplicatedEvent(event)
		return rewrite.events.length
	}).pipe(Effect.withSpan("Rewrite.apply", { attributes: { "rewrite.transform": rewrite.transform } }))

// ============================================================================
// Swapping in, and following a rewrite made elsewhere
// ============================================================================

/**
 * Options of {@link swap}.
 *
 * @since 0.1.0
 * @public
 */
export interface SwapOptions {
	/** The rewrite's id; a new UUIDv7 when absent. A device applying the hub's rewrite passes the hub's. */
	readonly id?: string
	/** When the rewrite was applied, in epoch milliseconds; now when absent. */
	readonly appliedAt?: number
}

/**
 * Swaps a verified plan into `store`, in place: the store's history becomes
 * the plan's (`AliasTable.swap`). Every id the plan changed stays resolvable
 * (`getById(old)` answers the new event with `aliasOf: old`), every new event
 * keeps the sync state of the event it replaces, and the store's layout
 * record names the rewrite (its id, the transform's name, when). Swapping the
 * same rewrite id again changes nothing.
 *
 * Verify the plan first ({@link apply} into an empty copy, {@link verify}):
 * `swap` checks each new event as `insertReplicatedEvent` does, not the
 * query law. A store that serves the verified copy instead swaps the plan
 * into the copy, which then records the aliases and the rewrite only.
 *
 * **Example** (Swapping a verified rewrite into the store)
 *
 * ```ts
 * import { Effect, Layer } from "effect"
 * import { Actor, Commands, EventStore, Rewrite } from "causalog"
 * import { Memory } from "causalog/memory"
 * import { LoanBook, library, setup } from "./library.js"
 *
 * const withoutHyphens = Rewrite.transform("IsbnWithoutHyphens", {
 *   registry: library,
 *   tags: ["BookAdded"],
 *   map: (book) => ({ payload: { ...book.payload, isbn: book.payload.isbn.replaceAll("-", "") } }),
 * })
 *
 * const program = Effect.scoped(
 *   Effect.gen(function* () {
 *     const original = yield* Layer.build(Memory.layer(library))
 *     const { book, member } = yield* setup.pipe(Actor.provide(Actor.test()), Effect.provide(original))
 *     yield* Commands.run(LoanBook, { book, member, day: "2026-12-14" }).pipe(Actor.provide(Actor.test()), Effect.provide(original))
 *     const plan = yield* Rewrite.plan(original, withoutHyphens)
 *     const copy = yield* Layer.build(Memory.layer(library))
 *     yield* Rewrite.apply(plan, copy)
 *     yield* Rewrite.verify(original, copy, plan, { queries: [] })
 *     yield* Rewrite.swap(original, plan)
 *     // The old id still answers: the new event, with `aliasOf` the id asked for.
 *     const store = yield* Effect.provide(EventStore.for(library), original)
 *     const now = yield* store.getById(book)
 *     console.log(now.id === plan.aliases.get(book), now.aliasOf === book) // true true
 *   })
 * )
 *
 * Effect.runPromise(program)
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const swap = (
	store: Context.Context<AliasTable>,
	rewrite: RewritePlan,
	options: SwapOptions = {}
): Effect.Effect<SwapResult, StorageFailure | ReplicatedEventRefused> =>
	Effect.gen(function* () {
		const id = options.id ?? (yield* makeUuid7)
		const appliedAt = options.appliedAt ?? (yield* Clock.currentTimeMillis)
		return yield* Context.get(store, AliasTable).swap({
			id,
			transform: rewrite.transform,
			appliedAt,
			events: rewrite.events,
			aliases: rewrite.aliases,
		})
	}).pipe(Effect.withSpan("Rewrite.swap", { attributes: { "rewrite.transform": rewrite.transform } }))

/**
 * A rewrite made elsewhere (the hub's), as {@link follow} takes it: its transform's name and id map.
 *
 * @since 0.1.0
 * @public
 */
export interface ForeignRewrite {
	readonly transform: string
	/** `old → new` for every id the rewrite changed where it was made. */
	readonly aliases: ReadonlyMap<string, string>
}

/**
 * The plan that brings `store` to a rewrite made elsewhere whose transform it
 * does not have: reads the store's events in its order, parents first, and
 *
 * - for an event the rewrite's map names, takes the new event from `fetch`
 *   (the hub's), with any parent of it the store neither holds nor has
 *   planned fetched first;
 * - for any other event, keeps its content and renames its backlinks to its
 *   parents' new ids, re-hashed: an event the hub never saw (a pending one)
 *   whose parents were rewritten gets a new id, aliased in the plan.
 *
 * The plan's `aliases` are the map's entries for the events the store holds
 * and the store's own; `changed` counts the events the map named.
 *
 * **Example** (Following the hub's rewrite on a device without the transform)
 *
 * ```ts
 * import { Effect, Layer } from "effect"
 * import { Actor, Rewrite } from "causalog"
 * import { Memory } from "causalog/memory"
 * import { footprintSetup, library } from "./library.js"
 *
 * const withoutHyphens = Rewrite.transform("IsbnWithoutHyphens", {
 *   registry: library,
 *   tags: ["BookAdded"],
 *   map: (book) => ({ payload: { ...book.payload, isbn: book.payload.isbn.replaceAll("-", "") } }),
 * })
 *
 * const program = Effect.scoped(
 *   Effect.gen(function* () {
 *     const original = yield* Layer.build(Memory.layer(library))
 *     // The guide's setup: a book, a member, and a loan of the book.
 *     yield* footprintSetup.pipe(Actor.provide(Actor.test()), Effect.provide(original))
 *     // A device holding the hub's history (`original`), without the transform.
 *     const device = yield* Layer.build(Memory.layer(library))
 *     const keep = Rewrite.transform("Copy", { registry: library, tags: [], map: () => undefined })
 *     yield* Rewrite.apply(yield* Rewrite.plan(original, keep), device)
 *     const hub = yield* Rewrite.plan(original, withoutHyphens)
 *     // The hub's id map, and its events by id (over the wire, on a real device).
 *     const fetch = (id: string) => Effect.sync(() => hub.events.find((event) => event.id === id)!)
 *     const followed = yield* Rewrite.follow(device, { transform: hub.transform, aliases: hub.aliases }, fetch)
 *     console.log([...followed.aliases].every(([old, id]) => hub.aliases.get(old) === id)) // true
 *   })
 * )
 *
 * Effect.runPromise(program)
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const follow = <E>(
	store: Context.Context<EventStoreReader>,
	rewrite: ForeignRewrite,
	fetch: (id: string) => Effect.Effect<FetchEventResponse, E>
): Effect.Effect<RewritePlan, StorageFailure | E> =>
	Effect.gen(function* () {
		const nodes = yield* readAll(Context.get(store, EventStoreReader))
		const held = new Set(nodes.map((node) => node.id as string))
		const aliases = new Map<string, string>()
		const events: Array<FetchEventResponse> = []
		const planned = new Set<string>()
		let changed = 0
		/** The hub's event `id`, after every parent of it the store will not hold. */
		const fetchClosure = (id: string): Effect.Effect<void, E> =>
			Effect.gen(function* () {
				if (planned.has(id)) return
				const event = yield* fetch(id)
				for (const parent of Object.values(event.backlinks) as ReadonlyArray<string>) {
					if (!planned.has(parent) && !(held.has(parent) && !rewrite.aliases.has(parent))) {
						yield* fetchClosure(parent)
					}
				}
				if (planned.has(id)) return
				planned.add(id)
				events.push(event)
			})
		for (const node of nodes) {
			const oldId = node.id as string
			const target = rewrite.aliases.get(oldId)
			if (target !== undefined) {
				changed++
				if (target !== oldId) aliases.set(oldId, target)
				yield* fetchClosure(target)
				continue
			}
			const renamed = Object.fromEntries(
				Object.entries(node.parents).map(([key, parent]) => [key, aliases.get(parent) ?? parent])
			)
			const id: string = hashEvent({
				tag: node.tag,
				payload: node.encodedPayload,
				occurredAt: node.occurredAt,
				backlinks: renamed,
			})
			if (id !== oldId) aliases.set(oldId, id)
			if (planned.has(id)) continue
			planned.add(id)
			events.push({
				id,
				tag: node.tag,
				payload: node.encodedPayload,
				occurredAt: node.occurredAt,
				persistedAt: node.stored.persistedAt,
				backlinks: renamed,
				...(node.rev === undefined ? {} : { rev: node.rev }),
			} as FetchEventResponse)
		}
		return { transform: rewrite.transform, events, aliases, changed }
	}).pipe(Effect.withSpan("Rewrite.follow", { attributes: { "rewrite.transform": rewrite.transform } }))

// ============================================================================
// Verification
// ============================================================================

/**
 * One query of the law and the parameters it runs with, in the original's ids ({@link check}).
 *
 * @since 0.1.0
 * @public
 */
export interface QueryCheck {
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the registry varies per query
	readonly query: Query<string, never, unknown, any>
	readonly params: ReadonlyArray<unknown>
}

/**
 * A query and the parameters the law runs it with, in the original's ids.
 *
 * **Example** (Checking a book's loans through the rewrite)
 *
 * ```ts
 * import { Effect, Layer } from "effect"
 * import { Actor, Commands, Rewrite } from "causalog"
 * import { Memory } from "causalog/memory"
 * import { LoanBook, LoansOfBook, library, setup } from "./library.js"
 *
 * const withoutHyphens = Rewrite.transform("IsbnWithoutHyphens", {
 *   registry: library,
 *   tags: ["BookAdded"],
 *   map: (book) => ({ payload: { ...book.payload, isbn: book.payload.isbn.replaceAll("-", "") } }),
 * })
 *
 * const program = Effect.scoped(
 *   Effect.gen(function* () {
 *     const original = yield* Layer.build(Memory.layer(library))
 *     const { book, member } = yield* setup.pipe(Actor.provide(Actor.test()), Effect.provide(original))
 *     yield* Commands.run(LoanBook, { book, member, day: "2026-12-14" }).pipe(Actor.provide(Actor.test()), Effect.provide(original))
 *     const plan = yield* Rewrite.plan(original, withoutHyphens)
 *     const copy = yield* Layer.build(Memory.layer(library))
 *     yield* Rewrite.apply(plan, copy)
 *     // The parameters in the original's ids: `verify` renames them for the copy.
 *     const report = yield* Rewrite.verify(original, copy, plan, { queries: [Rewrite.check(LoansOfBook, [{ book }])] })
 *     console.log(report.queries) // [ { query: 'LoansOfBook', runs: 1 } ]
 *   })
 * )
 *
 * Effect.runPromise(program)
 * ```
 *
 * @since 0.1.0
 * @public
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the registry varies per query
export const check = <Q extends Query<string, never, unknown, any>>(
	query: Q,
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the registry varies per query
	params: ReadonlyArray<Q extends Query<string, infer P, unknown, any> ? P : never>
): QueryCheck => ({ query, params })

/**
 * Options of {@link verify}.
 *
 * @since 0.1.0
 * @public
 */
export interface VerifyOptions {
	/** The queries the law is checked for, each with the parameters the caller supplies. */
	readonly queries: ReadonlyArray<QueryCheck>
}

/**
 * What {@link verify} checked.
 *
 * @since 0.1.0
 * @public
 */
export interface VerifyReport {
	/** Events of the rewritten store, each re-hashed. */
	readonly events: number
	/** Ids that changed. */
	readonly aliases: number
	/** Per query: how many parameter sets the law held for. */
	readonly queries: ReadonlyArray<{ readonly query: string; readonly runs: number }>
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
	if (value === null || typeof value !== "object") return false
	const proto = Object.getPrototypeOf(value)
	return proto === Object.prototype || proto === null
}

const sortedJson = (values: ReadonlyArray<unknown>): Array<unknown> =>
	values
		.map((v) => [JSON.stringify(v), v] as const)
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([, v]) => v)

/** A stored event as an answer holds it: id, tag, payload, backlinks, `occurredAt` and its ancestors. */
const isStoredEvent = (value: Record<string, unknown>): boolean =>
	"id" in value && "tag" in value && "backlinks" in value && "ancestors" in value && "stored" in value

/**
 * An answer (or parameters) in the form the law compares, every id renamed by
 * `rename`: plain objects with sorted keys; arrays in order; a `Map` as its
 * entries and a `Set` as its members, both sorted; a `DateTime` as epoch
 * milliseconds; any other value with a `toJSON` (Effect's data types) as that.
 * A stored event in an answer keeps its id, tag, payload, backlinks,
 * `occurredAt` and its ancestors as a sorted set, and drops `stored` (where a
 * store holds it, which differs between two stores).
 *
 * **Example** (Comparing two answers through an id map)
 *
 * ```ts
 * import { Rewrite } from "causalog"
 *
 * const aliases = new Map([["old-loan", "new-loan"]])
 * const original = new Set(["old-loan", "other-loan"])
 * const rewritten = new Set(["other-loan", "new-loan"])
 *
 * const same =
 *   JSON.stringify(Rewrite.comparable(original, (id) => aliases.get(id) ?? id)) ===
 *   JSON.stringify(Rewrite.comparable(rewritten))
 * console.log(same) // true: a set compares as its sorted members
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const comparable = (value: unknown, rename: (id: string) => string = (id) => id): unknown => {
	const go = (v: unknown): unknown => {
		if (typeof v === "string") return rename(v)
		if (v === null || typeof v !== "object") return v
		if (Array.isArray(v)) return v.map(go)
		if (DateTime.isDateTime(v)) return { $dateTime: DateTime.toEpochMillis(v) }
		if (v instanceof Map) return { $map: sortedJson([...v.entries()].map(([k, x]) => [go(k), go(x)])) }
		if (v instanceof Set) return { $set: sortedJson([...v].map(go)) }
		if (isPlainObject(v)) {
			const entries = Object.entries(v).filter(([k]) => !(k === "stored" && isStoredEvent(v)))
			const out: Record<string, unknown> = {}
			for (const [k, x] of entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
				out[rename(k)] = k === "ancestors" && isStoredEvent(v) && Array.isArray(x) ? sortedJson(x.map(go)) : go(x)
			}
			return out
		}
		const json = (v as { toJSON?: () => unknown }).toJSON
		return typeof json === "function" ? go(json.call(v)) : v
	}
	return go(value)
}

/**
 * Checks the rewritten store against the plan and the original:
 *
 * 1. every event of `rewritten` hashes to its id, and its ids are exactly the
 *    plan's ({@link RewriteEventsMismatched} otherwise);
 * 2. the query law, for each query and each of its parameters: the answer over
 *    `rewritten` with the parameters renamed through the id map equals the
 *    answer over `original` renamed through it, compared in the form
 *    {@link comparable} gives ({@link RewriteAnswerChanged} names the first that
 *    differs).
 *
 * A query with a `bound` and no materialisation policy whose fold reads more
 * events than its bound fails the check with `QueryBoundExceeded`, as
 * `Queries.run` does.
 *
 * The law holds for queries that do not read what the transform changed. A
 * query whose answer depends on ids themselves (their order, as a fold over
 * events with equal `occurredAt` does) is such a reader.
 *
 * **Example** (Verifying a rewritten copy)
 *
 * ```ts
 * import { Effect, Layer } from "effect"
 * import { Actor, Commands, Rewrite } from "causalog"
 * import { Memory } from "causalog/memory"
 * import { LoanBook, LoansOfBook, library, setup } from "./library.js"
 *
 * const withoutHyphens = Rewrite.transform("IsbnWithoutHyphens", {
 *   registry: library,
 *   tags: ["BookAdded"],
 *   map: (book) => ({ payload: { ...book.payload, isbn: book.payload.isbn.replaceAll("-", "") } }),
 * })
 *
 * const program = Effect.scoped(
 *   Effect.gen(function* () {
 *     const original = yield* Layer.build(Memory.layer(library))
 *     const { book, member } = yield* setup.pipe(Actor.provide(Actor.test()), Effect.provide(original))
 *     yield* Commands.run(LoanBook, { book, member, day: "2026-12-14" }).pipe(Actor.provide(Actor.test()), Effect.provide(original))
 *     const plan = yield* Rewrite.plan(original, withoutHyphens)
 *     const copy = yield* Layer.build(Memory.layer(library))
 *     yield* Rewrite.apply(plan, copy)
 *     const report = yield* Rewrite.verify(original, copy, plan, { queries: [Rewrite.check(LoansOfBook, [{ book }])] })
 *     console.log(report.events, report.aliases) // 3 2
 *   })
 * )
 *
 * Effect.runPromise(program)
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const verify = (
	original: Context.Context<EventStoreReader>,
	rewritten: Context.Context<EventStoreReader>,
	rewrite: RewritePlan,
	options: VerifyOptions
): Effect.Effect<
	VerifyReport,
	| ReadFailure
	| PositionFromAnotherInstance
	| QueryBoundExceeded
	| InputInvalid
	| RewriteEventsMismatched
	| RewriteAnswerChanged
> =>
	Effect.gen(function* () {
		const nodes = yield* readAll(Context.get(rewritten, EventStoreReader))
		const expected = new Set(rewrite.events.map((event) => event.id as string))
		const seen = new Set<string>()
		for (const node of nodes) {
			const id = node.id as string
			const computed: string = hashEvent({
				tag: node.tag,
				payload: node.encodedPayload,
				occurredAt: node.occurredAt,
				backlinks: node.parents,
			})
			if (computed !== id) {
				return yield* new RewriteEventsMismatched({ id, reason: "hash", detail: `its content hashes to ${computed}` })
			}
			if (!expected.has(id)) {
				return yield* new RewriteEventsMismatched({ id, reason: "unexpected", detail: "the plan does not hold it" })
			}
			seen.add(id)
		}
		for (const id of expected) {
			if (!seen.has(id)) {
				return yield* new RewriteEventsMismatched({ id, reason: "missing", detail: "the rewritten store does not hold it" })
			}
		}
		const rename = (id: string) => rewrite.aliases.get(id) ?? id
		const queries: Array<{ readonly query: string; readonly runs: number }> = []
		for (const { query, params } of options.queries) {
			for (const p of params) {
				const before = yield* runQuery(query as never, p as never).pipe(Effect.provide(original))
				const after = yield* runQuery(query as never, renameIds(p, rename) as never).pipe(Effect.provide(rewritten))
				const expectedAnswer = JSON.stringify(comparable(before.value, rename))
				const actualAnswer = JSON.stringify(comparable(after.value))
				if (expectedAnswer !== actualAnswer) {
					return yield* new RewriteAnswerChanged({
						query: query.name,
						params: JSON.stringify(comparable(p)),
						original: expectedAnswer,
						rewritten: actualAnswer,
					})
				}
			}
			queries.push({ query: query.name, runs: params.length })
		}
		return { events: nodes.length, aliases: rewrite.aliases.size, queries }
	}).pipe(Effect.withSpan("Rewrite.verify", { attributes: { "rewrite.transform": rewrite.transform } }))

/** Parameters with every string an old id renamed, keeping their shape (plain objects and arrays). */
const renameIds = (value: unknown, rename: (id: string) => string): unknown => {
	if (typeof value === "string") return rename(value)
	if (Array.isArray(value)) return value.map((v) => renameIds(v, rename))
	if (isPlainObject(value)) {
		return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, renameIds(v, rename)]))
	}
	return value
}
