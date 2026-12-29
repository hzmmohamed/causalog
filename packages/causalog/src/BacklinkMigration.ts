/**
 * Read-time backlink migration for `EventRegistry.addBacklink`.
 *
 * An event stored before a backlink was added lacks the key. Its bytes can
 * never be rewritten — the id is the hash of them — so every store presents
 * the backlink at READ time, derived by the `migrate` the registry holds.
 *
 * `migrate` sees only the event's causal past: the event itself and whatever
 * it reaches by following backlinks (a {@link ClosureNode}). It has no store in
 * its environment, so it cannot query sideways, and its result is a function of
 * the closure alone. Every replica holding the event holds that closure (stores
 * refuse an event whose parents they lack), so every replica derives the same
 * backlink — server and phone converge without coordinating. The result is
 * also checked at runtime: it must name an event in the closure, of the target
 * tag. A consequence the stores rely on: a migrated backlink points INTO the
 * ancestor closure, so `flat_ids` / `ancestors` already contain it and
 * lineage filters (`tracesTo`) need no change.
 *
 * Stored backlinks always win: an event that carries the key is never
 * migrated. Re-hashing and transmitting an event must use the stored record
 * (`EncodedEventNode.parents`), never a read event's `backlinks`, which carry
 * the migrated keys.
 *
 * See docs/history/2026-10-09-registry-evolution-migrate-deprecate.md.
 */
import { Cache, Effect, HashMap, HashSet, Option, SchemaIssue, Predicate, Schema } from "effect"

import { EventIdString } from "./EventHash.js"
import {
	BacklinkMigrationAnswerRejected,
	BacklinkMigrationThrew,
	BacklinkMissing,
	CausalParentMissing,
	StoredPayloadUndecodable,
	StoredTagUndeclared,
} from "./StoreErrors.js"
import type { BacklinkMigrationAnswerReason, BacklinkMigrationFailure, EventNotFound, StorageFailure } from "./StoreErrors.js"
import { isOptionalBacklink } from "./EventRegistry.js"
import type {
	OptionalBacklink,
	ReadOptionalBacklinkKeys,
	ReadRequiredBacklinkKeys,
	AnyRegistry,
	UnwrapBacklinkTarget,
} from "./EventRegistry.js"
import type { DistributedEventId, EventId } from "./GraphNode.js"
import type { StoredEvent } from "./Event.js"
import type { DateTime } from "effect"

const formatIssue = SchemaIssue.makeFormatterDefault()

// ============================================================================
// Types — the closure a migrate callback may see
// ============================================================================

/** The registry shape `ClosureNode` is computed over (an `events` record). */
export type ClosureEvents = Record<
	string,
	{
		readonly payload: Schema.Top
		readonly backlinks: Record<string, string | readonly string[] | OptionalBacklink<string>>
	}
>

/** The tag(s) a backlink definition points at. */
type BacklinkTargets<Definition> =
	Definition extends OptionalBacklink<infer Tag>
		? Tag
		: Definition extends readonly (infer Tag)[]
			? Tag
			: Definition

/**
 * An event of the causal past, as `migrate` sees it: its content, its
 * `backlinks` (the ids, as on a read event), and `follow`, a way to follow
 * them further into the past. Nothing else — no store, no
 * descendants, no siblings. Following a backlink is an Effect with no
 * requirements; it fails with a {@link BacklinkMigrationFailure}.
 *
 * A union `Tags` gives a discriminated union on `tag` (polymorphic backlinks).
 *
 * @since 0.1.0
 * @experimental
 */
export type ClosureNode<Events extends ClosureEvents, Tags extends keyof Events & string> = {
	[T in Tags]: ClosureNodeSingle<Events, T>
}[Tags]

/**
 * An event of the causal past of one tag, as `migrate` sees it: one member of {@link ClosureNode}.
 *
 * @since 0.1.0
 * @experimental
 */
export interface ClosureNodeSingle<
	Events extends ClosureEvents,
	Tag extends keyof Events & string,
> {
	readonly id: EventId<Tag>
	readonly tag: Tag
	/** Decoded with the registry's read schema (payload revisions applied). */
	readonly payload: Schema.Schema.Type<Events[Tag]["payload"]>
	readonly occurredAt: DateTime.Utc
	/** Ids of every event in this event's causal past. */
	readonly ancestors: ReadonlyArray<string>
	/** The parent's id each backlink key names, as on a read event; an optional key is absent when not set. */
	readonly backlinks: {
		readonly [K in ReadRequiredBacklinkKeys<Events[Tag]["backlinks"]> &
			string]: DistributedEventId<BacklinkTargets<Events[Tag]["backlinks"][K]> & string>
	} & {
		readonly [K in ReadOptionalBacklinkKeys<Events[Tag]["backlinks"]> & string]?: DistributedEventId<
			UnwrapBacklinkTarget<Events[Tag]["backlinks"][K]> & string
		>
	}
	/**
	 * Follows a backlink to the event it names, as a closure node:
	 * `returned.follow.loan.pipe(Effect.map((loan) => loan.backlinks.book))`. An
	 * optional key gives an `Option`.
	 */
	readonly follow: ClosureFollow<Events, Tag>
}

/**
 * The events `follow` reaches from a closure node of `Tag`: an Effect per backlink key.
 *
 * @since 0.1.0
 * @experimental
 */

export type ClosureFollow<Events extends ClosureEvents, Tag extends keyof Events & string> = {
	readonly [K in ReadRequiredBacklinkKeys<Events[Tag]["backlinks"]> & string]: Effect.Effect<
		ClosureNode<Events, BacklinkTargets<Events[Tag]["backlinks"][K]> & keyof Events & string>,
		BacklinkMigrationFailure
	>
} & {
	readonly [K in ReadOptionalBacklinkKeys<Events[Tag]["backlinks"]> & string]: Effect.Effect<
		Option.Option<
			ClosureNode<Events, UnwrapBacklinkTarget<Events[Tag]["backlinks"][K]> & keyof Events & string>
		>,
		BacklinkMigrationFailure
	>
}

/**
 * What `addBacklink` stores on the event definition, in registration order.
 * `migrate` is erased here; `addBacklink` types it.
 *
 * @since 0.1.0
 * @experimental
 */
export interface BacklinkMigrationSpec {
	readonly key: string
	/** The target tag, or the members of a union target. */
	readonly targets: ReadonlyArray<string>
	readonly required: boolean
	readonly migrate: (
		// eslint-disable-next-line @typescript-eslint/no-explicit-any -- erased at storage; typed at the addBacklink call site
		event: any
	) => Effect.Effect<unknown, unknown, never>
}

/**
 * The migrations registered for `tag`, in the order they were added.
 *
 * **Example** (The backlinks a tag's old events get at read time)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { backlinkMigrationsOf } from "causalog/store/authoring"
 * import { library } from "./library.js"
 *
 * const revised = library.addBacklink("BookReturned", { book: "BookAdded" }, {
 *   migrate: (returned) => returned.follow.loan.pipe(Effect.map((loan) => loan.backlinks.book)),
 * })
 *
 * export const keys = backlinkMigrationsOf(revised, "BookReturned").map((spec) => [spec.key, spec.targets, spec.required])
 * // [["book", ["BookAdded"], true]]
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const backlinkMigrationsOf = (
	registry: AnyRegistry,
	tag: string
): ReadonlyArray<BacklinkMigrationSpec> => {
	const definition: unknown = registry.events[tag]
	return Predicate.hasProperty(definition, "backlinkMigrations") &&
		Array.isArray(definition.backlinkMigrations)
		? (definition.backlinkMigrations as ReadonlyArray<BacklinkMigrationSpec>)
		: []
}

/** Does any registered migration of `tag` apply to an event stored with `stored` backlinks? */
export const lacksMigratedKey = (
	registry: AnyRegistry,
	tag: string,
	stored: Readonly<Record<string, string>>
): boolean =>
	backlinkMigrationsOf(registry, tag).some((spec) => !Predicate.hasProperty(stored, spec.key))

// ============================================================================
// Migrator
// ============================================================================

/** Migrated keys of one event: key → target id, or none (optional, absent). */
export type MigratedBacklinks = HashMap.HashMap<string, Option.Option<string>>

/**
 * Where a store keeps derived backlinks beyond this process (Postgres: a side
 * table). Optional — the in-memory cache is always used.
 */
export interface MigrationMaterialisation {
	readonly load: (eventId: string) => Effect.Effect<MigratedBacklinks, StorageFailure>
	readonly save: (
		eventId: string,
		tag: string,
		migrated: MigratedBacklinks
	) => Effect.Effect<void, StorageFailure>
}

export interface BacklinkMigrator {
	/**
	 * The event with every added backlink its stored record lacks filled in
	 * (`backlinks`). Identity for events that need nothing — the common case
	 * costs one registry lookup.
	 */
	readonly apply: <N extends StoredEvent<AnyRegistry, string>>(
		node: N
	) => Effect.Effect<N, BacklinkMigrationFailure>
	/**
	 * The backlinks of events about to be appended as reads will present them:
	 * as written, plus every added backlink a writer omitted, derived the same
	 * way. `pending` is the chain in order; its events may be one another's
	 * ancestors. Nothing is cached or materialised — the events are not stored
	 * yet. Rule checking uses this so a writer omitting an added key cannot
	 * pass a rule its readers would see broken.
	 */
	readonly derivePending: (
		pending: ReadonlyArray<SourceEvent>
	) => Effect.Effect<ReadonlyArray<Readonly<Record<string, string>>>, BacklinkMigrationFailure>
}

/** A stored event, as the migrator needs to read it. */
type RawNode = StoredEvent<AnyRegistry, string>

/**
 * What the migrator reads of an event: a stored one read decoded and
 * unmigrated (a {@link StoredEvent}, whose `backlinks` are then the stored
 * record's), or one about to be appended, which carries its `encodedPayload`
 * and, like an encoded node, its `parents` as written.
 */
export type SourceEvent =
	| RawNode
	| {
			readonly id: string
			readonly tag: string
			readonly encodedPayload: unknown
			/** Backlinks as written: key → parent id. */
			readonly parents: unknown
			readonly occurredAt: DateTime.Utc
			readonly ancestors: ReadonlyArray<string>
	  }

type FetchSource = (
	id: string
) => Effect.Effect<SourceEvent, EventNotFound | StorageFailure>

const asRecord = (value: unknown): Readonly<Record<string, string>> =>
	Predicate.isObject(value) ? (value as Record<string, string>) : {}

/** The backlinks `node` carries: a read event's `backlinks`, or a pending event's `parents` as written. */
const backlinksOf = (node: SourceEvent): Readonly<Record<string, string>> =>
	asRecord("encodedPayload" in node ? node.parents : node.backlinks)

const isEventId = Schema.is(EventIdString)

/** Whether `error` is one a migration fails with, so a `migrate` that passes one on is not said to have thrown. */
const isMigrationFailure = (error: unknown): error is BacklinkMigrationFailure =>
	Predicate.isTagged(error, "BacklinkMigrationThrew") ||
	Predicate.isTagged(error, "BacklinkMigrationAnswerRejected") ||
	Predicate.isTagged(error, "StoredPayloadUndecodable") ||
	Predicate.isTagged(error, "StoredTagUndeclared") ||
	Predicate.isTagged(error, "BacklinkMissing") ||
	Predicate.isTagged(error, "CausalParentMissing") ||
	Predicate.isTagged(error, "StorageUnreachable") ||
	Predicate.isTagged(error, "StorageBusy") ||
	Predicate.isTagged(error, "StorageRejected")

/** Events whose migrated keys a migrator keeps in memory, unless told otherwise. */
export const DEFAULT_MIGRATION_CACHE_CAPACITY = 10_000

export const makeBacklinkMigrator = (
	registry: AnyRegistry,
	options: {
		/**
		 * The stored event, UNmigrated. The migrator follows backlinks with it
		 * and migrates ancestors itself.
		 */
		readonly fetchRaw: (
			id: string
		) => Effect.Effect<RawNode, EventNotFound | StorageFailure>
		readonly materialisation?: MigrationMaterialisation
		/**
		 * Events whose migrated keys are kept in memory; the least recently
		 * used are dropped past it (and loaded or derived again when read).
		 * Defaults to {@link DEFAULT_MIGRATION_CACHE_CAPACITY}.
		 */
		readonly cacheCapacity?: number
	}
): Effect.Effect<BacklinkMigrator> =>
	Effect.gen(function* () {
		// Read with getOption and filled with set; the lookup is never called.
		const cache = yield* Cache.make<string, MigratedBacklinks>({
			capacity: options.cacheCapacity ?? DEFAULT_MIGRATION_CACHE_CAPACITY,
			lookup: (id) => Effect.die(new Error(`backlink migration cache: no lookup (${id})`)),
		})

		const rejected = (node: SourceEvent, key: string, reason: BacklinkMigrationAnswerReason, answer: unknown) =>
			new BacklinkMigrationAnswerRejected({
				eventId: String(node.id),
				tag: node.tag,
				key,
				reason,
				answer: String(answer),
			})

		/** Stored backlinks plus every migrated key that resolved to an id. */
		const effectiveRecord = (
			node: SourceEvent,
			migrated: MigratedBacklinks
		): Readonly<Record<string, string>> =>
			HashMap.reduce(migrated, { ...backlinksOf(node) }, (acc, target, key) =>
				Option.match(target, {
					onNone: () => acc,
					onSome: (id) => ({ ...acc, [key]: id }),
				})
			)

		/**
		 * The resolver over events read with `fetch`. Events in `pending` are not
		 * stored: their derivations are neither loaded, materialised nor cached.
		 */
		const resolverFor = (fetch: FetchSource, pending: HashSet.HashSet<string>) => {
			const fetchAncestor = (
				id: string,
				from: SourceEvent,
				key: string
			): Effect.Effect<SourceEvent, BacklinkMigrationFailure> =>
				fetch(id).pipe(
					Effect.catchTag("EventNotFound", () =>
						Effect.fail(new CausalParentMissing({ id, tag: from.tag, backlink: key }))
					)
				)

			/**
			 * The closure node of `node`, exposing the definition's backlinks minus
			 * `hidden` (keys not yet derived when the migrate running now was
			 * registered).
			 */
			const closureNode = (
				node: SourceEvent,
				backlinks: Readonly<Record<string, string>>,
				hidden: HashSet.HashSet<string>
			): Effect.Effect<unknown, BacklinkMigrationFailure> =>
				Effect.gen(function* () {
					const definition = registry.events[node.tag]
					if (definition === undefined) {
						// No built-in store reaches this: their reads die with StoredPayloadUndecodable
						// (UNKNOWN_TAG) for a row of an undeclared tag before the migrator sees it, and an
						// append's events are of declared tags. It guards a `fetchRaw` that hands one over.
						return yield* new StoredTagUndeclared({ eventId: String(node.id), tag: node.tag })
					}
					const payload = !("encodedPayload" in node)
						? node.payload
						: yield* Schema.decodeUnknownEffect(definition.payload)(node.encodedPayload, {
								onExcessProperty: "error",
							}).pipe(
								Effect.mapError(
									(e) =>
										new StoredPayloadUndecodable({
											eventId: String(node.id),
											tag: node.tag,
											detail: formatIssue(e.issue),
										})
								)
							)
					const keys = Object.keys(definition.backlinks).filter((key) => !HashSet.has(hidden, key))
					const follow = (key: string) => {
						const optional = isOptionalBacklink(definition.backlinks[key])
						const id = Option.fromNullishOr(backlinks[key])
						const parent = (parentId: string) =>
							Effect.suspend(() =>
								fetchAncestor(parentId, node, key).pipe(
									Effect.flatMap((raw) =>
										resolve(raw).pipe(
											Effect.flatMap((migrated) =>
												closureNode(raw, effectiveRecord(raw, migrated), HashSet.empty())
											)
										)
									)
								)
							)
						return optional
							? Option.match(id, {
									onNone: () => Effect.succeed(Option.none()),
									onSome: (parentId) => Effect.map(parent(parentId), Option.some),
								})
							: Option.match(id, {
									onNone: () => Effect.fail(new BacklinkMissing({ eventTag: node.tag, backlinkKey: key })),
									onSome: parent,
								})
					}
					return {
						id: node.id,
						tag: node.tag,
						payload,
						occurredAt: node.occurredAt,
						ancestors: node.ancestors,
						backlinks: Object.fromEntries(
							keys.flatMap((key) => (backlinks[key] == null ? [] : [[key, backlinks[key]]]))
						),
						follow: Object.fromEntries(keys.map((key) => [key, follow(key)])),
					}
				})

			/** Run one migration against `node` and check what it returned. */
			const runSpec = (
				node: SourceEvent,
				spec: BacklinkMigrationSpec,
				index: number,
				specs: ReadonlyArray<BacklinkMigrationSpec>,
				soFar: Readonly<Record<string, string>>
			): Effect.Effect<Option.Option<string>, BacklinkMigrationFailure> =>
				Effect.gen(function* () {
					const hidden = HashSet.fromIterable(specs.slice(index).map((later) => later.key))
					const view = yield* closureNode(node, soFar, hidden)
					const result = yield* spec
						.migrate(view)
						.pipe(
							Effect.mapError((e) =>
								isMigrationFailure(e)
									? e
									: new BacklinkMigrationThrew({
											eventId: String(node.id),
											tag: node.tag,
											key: spec.key,
											detail: Predicate.hasProperty(e, "message") ? String(e.message) : String(e),
											cause: e,
										})
							)
						)
					const target: Option.Option<unknown> = spec.required
						? Option.some(result)
						: Option.isOption(result)
							? result
							: Option.some(result)
					return yield* Option.match(target, {
						onNone: () => Effect.succeed(Option.none<string>()),
						onSome: (id) => validate(node, spec, id),
					})
				})

			/**
			 * The derived id must be a closure member of the target tag. An answer in
			 * the causal past is an id whatever its form; any other must at least have
			 * an id's form to be told apart from one that is not an id.
			 */
			const validate = (
				node: SourceEvent,
				spec: BacklinkMigrationSpec,
				id: unknown
			): Effect.Effect<Option.Option<string>, BacklinkMigrationFailure> =>
				typeof id !== "string" || (!node.ancestors.includes(id) && !isEventId(id))
					? Effect.fail(rejected(node, spec.key, "notAnId", id))
					: !node.ancestors.includes(id)
						? Effect.fail(rejected(node, spec.key, "outsideCausalPast", id))
						: fetchAncestor(id, node, spec.key).pipe(
								Effect.filterOrFail(
									(target) => spec.targets.includes(target.tag),
									() => rejected(node, spec.key, "wrongTag", id)
								),
								Effect.as(Option.some(id))
							)

			/** Derive (or recall) every migrated key `node` lacks. */
			const resolve = (
				node: SourceEvent
			): Effect.Effect<MigratedBacklinks, BacklinkMigrationFailure> =>
				Effect.gen(function* () {
					const specs = backlinkMigrationsOf(registry, node.tag)
					const stored = backlinksOf(node)
					const missing = specs.filter((spec) => !Predicate.hasProperty(stored, spec.key))
					if (missing.length === 0) return HashMap.empty()

					const id = String(node.id)
					const isStored = !HashSet.has(pending, id)
					const covers = (migrated: MigratedBacklinks) =>
						missing.every((spec) => HashMap.has(migrated, spec.key))

					const cached = yield* Cache.getOption(cache, id)
					if (Option.exists(cached, covers)) {
						return Option.getOrElse(cached, () => HashMap.empty())
					}

					const loaded =
						!isStored || options.materialisation === undefined
							? HashMap.empty<string, Option.Option<string>>()
							: yield* options.materialisation.load(id)

					// In registration order: each migrate sees the keys derived before it.
					const { migrated, derived } = yield* Effect.reduce(
						specs.map((spec, index) => [spec, index] as const),
						() => ({
							migrated: loaded,
							derived: false,
						}),
						(acc, [spec, index]) =>
							Predicate.hasProperty(stored, spec.key) || HashMap.has(acc.migrated, spec.key)
								? Effect.succeed(acc)
								: runSpec(node, spec, index, specs, effectiveRecord(node, acc.migrated)).pipe(
										Effect.map((target) => ({
											migrated: HashMap.set(acc.migrated, spec.key, target),
											derived: true,
										}))
									)
					)

					if (!isStored) return migrated

					if (derived && options.materialisation !== undefined) {
						yield* options.materialisation
							.save(id, node.tag, migrated)
							.pipe(
								Effect.catch((e) =>
									Effect.logWarning(
										`backlink migration: could not materialise ${node.tag} ${id}; it will be derived again`,
										e
									)
								)
							)
					}
					yield* Cache.set(cache, id, migrated)
					return migrated
				})

			return resolve
		}

		const resolveStored = resolverFor(options.fetchRaw, HashSet.empty())

		const apply = <N extends RawNode>(node: N): Effect.Effect<N, BacklinkMigrationFailure> =>
			!lacksMigratedKey(registry, node.tag, backlinksOf(node))
				? Effect.succeed(node)
				: resolveStored(node).pipe(
						Effect.map((migrated) => withMigratedBacklinks(node, migrated)),
						Effect.withSpan("causalog.backlink_migration", {
							attributes: {
								"event.id": String(node.id),
								"event.tag": node.tag,
							},
						})
					)

		const derivePending = (
			pending: ReadonlyArray<SourceEvent>
		): Effect.Effect<ReadonlyArray<Readonly<Record<string, string>>>, BacklinkMigrationFailure> => {
			const byId = HashMap.fromIterable(pending.map((event) => [event.id, event] as const))
			const resolve = resolverFor(
				(id) =>
					Option.match(HashMap.get(byId, id), {
						onSome: (event) => Effect.succeed(event),
						onNone: () => options.fetchRaw(id),
					}),
				HashSet.fromIterable(HashMap.keys(byId))
			)
			return Effect.forEach(pending, (event) =>
				!lacksMigratedKey(registry, event.tag, backlinksOf(event))
					? Effect.succeed(backlinksOf(event))
					: resolve(event).pipe(Effect.map((migrated) => effectiveRecord(event, migrated)))
			)
		}

		return { apply, derivePending }
	})

/**
 * Present migrated keys on an event's `backlinks` (a key that resolved to no
 * event stays absent). `ancestors` is untouched: a migrated backlink points
 * into the closure, so the stored event is what it was.
 */
export const withMigratedBacklinks = <N extends RawNode>(
	node: N,
	migrated: MigratedBacklinks
): N => ({
	...node,
	backlinks: {
		...(node.backlinks as object),
		...Object.fromEntries(
			[...HashMap.entries(migrated)].flatMap(([key, target]) =>
				Option.match(target, { onNone: () => [], onSome: (id) => [[key, id]] })
			)
		),
	},
})
