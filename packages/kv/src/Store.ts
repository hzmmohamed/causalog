/**
 * The key-value event store: one instance over a {@link ListenableKeyValueStore}.
 * The layer that provides it is in `Layers.ts`; the keys and the index are in
 * `Layout.ts`.
 *
 * Reads answer from the index (built when the store opens, kept current from
 * the backing's listener); writes go to the backing first and reach the index
 * only once written. Writes are serialised in this instance: the conflict check
 * of an append and its write run under one permit, so no append validated
 * against the same context lands in between. One instance appends to a backing
 * at a time (the sequence counter is not shared); others over the same backing
 * read, and hear each write through the listener.
 */
import { Clock, DateTime, Effect, Filter, Option, PubSub, Random, Result, Schema, Semaphore, Stream } from "effect"
import type { Context } from "effect"
import {
	aboveBackupWatermark,
	buildEncodedEventNode,
	buildPendingChains,
	buildStoredEvent,
	checkReplicatedChain,
	closeOverPendingAncestors,
	decodeStoredPayload,
	descendantsFirst,
	deviceLedgerOver,
	followAliases,
	getByIdWithTag,
	ID_FORMAT_VERSION,
	isPending,
	makeBacklinkMigrator,
	parentIdsOf,
	pinnedFilters,
	planAppend,
	positionSequence,
	presentBacklinks,
	quarantineOver,
	queryOf,
	refusalOf,
	replicateFromRemote as replicateShared,
	reportUndecodable,
	resolveNegatingTags,
	seqPositionFor,
	sequenceBounds,
	sequenceStart,
	swapSteps,
	unregisteredTagCounts,
} from "causalog/internal"
import { HubCommitTokenSchema, hubSequenceOf } from "causalog/sync-ports"
import type {
	AppendableChain,
	AppendError,
	AppendOptions,
	PathAgreementReader,
	RawEventRecord,
	ReplicatedEventRefused,
	ReplicatedParent,
	StoreInstance,
} from "causalog/internal"
import type { AuthoredSyncState, EventChain, HubWatermark, LocalTagStats, PersistedEvent } from "causalog/sync-ports"
import { EventNotFoundError, OptimisticLockError, StoredRowUndecodable, type StorageFailure } from "causalog"
import type { AliasTable, RewriteRecord, SwapRequest, SwapResult } from "causalog/store/authoring"
import type { EventStore, StoredEvent } from "causalog"
import { backingFailureOf, filterMatcher, resolveLocalOnlyTags, storageFailureOf } from "causalog/store/authoring"
import type {
	AppendResult,
	EventDeletionRefused,
	FilterExpr,
	OnUndecodable,
	Position,
	PositionFromAnotherInstance,
	QueryBounds,
	QueryOptions,
	SealedEventRegistry,
	SubscribeOptions,
	TagsOfFilter,
	UndecodableEvent,
} from "causalog/store"
import type {
	CaptureOptions,
	DistributedEventIdBrand,
	EncodedEventNode,
	PendingChainsOptions,
	ReadContext,
} from "causalog/store/authoring"

import { decodeNode, decodeStoredRewrite, decodeSyncedMark, encodeNode, encodeStoredRewrite, encodeSyncedMark, EventIndex, keysFor, KV_LAYOUT_VERSION } from "./Layout.js"
import type { StoredRewrite } from "./Layout.js"
import type { EventNode } from "./Layout.js"
import type { KeyValueEntry } from "./ListenableKeyValueStore.js"
import { runKvMigrations } from "./Migrations.js"
import { elapsedMs, resolveCallLabel } from "./Metrics.js"
import type { KvStoreMetric, KvStoreOp } from "./Metrics.js"
import type { KvStoreOptions } from "./Options.js"
import { pendingNodes, syncProgressOf, unsyncedVerdict } from "./SyncState.js"
import type { SyncStateContext, Verdict } from "./SyncState.js"

type EventStoreService = Context.Service.Shape<typeof EventStore>

/** What a subscriber hears: an event the index admitted. */
interface Arrival {
	readonly id: string
	readonly sequence: number
}

/** What a backing call or a stored record's check threw, as a storage failure (P-3: a backing's own tag passes through). */
const storageError = (cause: unknown, message?: string) => backingFailureOf(cause, message)

// ============================================================================
// Reading the index (the memory store's semantics)
// ============================================================================

/**
 * The tags an expression can select, or `undefined` when it can select any
 * (an `and` of nothing matches every event).
 */
const tagBound = <Reg extends SealedEventRegistry>(filter: FilterExpr<Reg>): ReadonlySet<string> | undefined => {
	if (filter._tag === "LineageEventFilter") return new Set([filter.eventTag])
	const parts = filter.filters.map(tagBound)
	if (filter._tag === "FilterOr") {
		const union = new Set<string>()
		for (const part of parts) {
			if (part === undefined) return undefined
			for (const tag of part) union.add(tag)
		}
		return union
	}
	const bounded = parts.filter((part): part is ReadonlySet<string> => part !== undefined)
	if (bounded.length === 0) return undefined
	return new Set([...bounded[0]!].filter((tag) => bounded.every((part) => part.has(tag))))
}

/** The events a filter can select, in sequence order: its tags' lists, merged. */
const candidates = <Reg extends SealedEventRegistry>(index: EventIndex, filter: FilterExpr<Reg>): Array<EventNode> => {
	const bound = tagBound(filter)
	if (bound === undefined) return [...index.inSequence]
	const tags = [...bound]
	const nodes = tags.flatMap((tag) => index.byTag.get(tag) ?? [])
	if (tags.length > 1) nodes.sort((a, b) => a.sequenceNumber - b.sequenceNumber)
	return nodes
}

/**
 * What the matcher needs of a stored node. A node with backlinks but no
 * materialised paths (a replicated event) gives none, so a role path matches
 * it as path-free lineage rather than never.
 */
const matchable = (node: EventNode) => ({
	id: node.id,
	tag: node.tag,
	occurredAt: DateTime.toEpochMillis(node.occurredAt),
	payload: node.payload,
	ancestors: node.flatIds,
	...(Object.keys(node.backlinkPaths).length === 0 && Object.keys(node.backlinks).length > 0
		? {}
		: { backlinkPaths: node.backlinkPaths }),
})

/** A held node as the store-agnostic raw record, at its position in this store. */
const rawOf = (node: EventNode, positionOf: (seq: number) => Position): RawEventRecord => ({
	id: node.id,
	tag: node.tag,
	backlinks: node.backlinks,
	position: positionOf(node.sequenceNumber),
	occurredAt: node.occurredAt,
	persistedAt: node.persistedAt,
	ancestorClosure: node.flatIds,
	rev: node.rev,
})

const decodeEventNode = <
	Reg extends SealedEventRegistry,
	Tag extends keyof Reg["events"] & string = keyof Reg["events"] & string,
>(
	registry: Reg,
	node: EventNode,
	positionOf: (seq: number) => Position
): Result.Result<StoredEvent<Reg, Tag>, UndecodableEvent> =>
	Result.map(
		decodeStoredPayload(registry, {
			id: node.id,
			tag: node.tag,
			sequenceNumber: node.sequenceNumber,
			payload: node.payload,
			rev: node.rev,
		}),
		(payload) => buildStoredEvent<Reg, Tag>(registry, rawOf(node, positionOf), payload)
	)

// ============================================================================
// The store
// ============================================================================

export const make = <Reg extends SealedEventRegistry>(
	eventRegistry: Reg,
	options: KvStoreOptions
) =>
	Effect.gen(function* () {
		const kv = options.store
		const prefix = options.prefix ?? "causalog:"
		const keys = keysFor(prefix)
		const onMetric = options.onMetric
		const localOnly = yield* resolveLocalOnlyTags(eventRegistry, options)
		/** Never deleted while what they negate stays: see `RetentionOptions`. */
		const negating = yield* resolveNegatingTags(eventRegistry, options)

		/**
		 * One call to the backing. A backing says it cannot be reached, or is
		 * busy, by throwing `StorageUnreachable` or `StorageBusy`, which pass
		 * through; anything else it throws is `StorageRejected`.
		 */
		const backing = <A>(what: string, f: () => A): Effect.Effect<A, StorageFailure> =>
			Effect.try({ try: f, catch: (cause) => storageError(cause, `key-value store: ${what} failed`) })

		/** Reports one metric of `op`, when `onMetric` is set. */
		const emit = (op: KvStoreOp, startNanos: bigint, scanned: number, hits: number) =>
			onMetric === undefined
				? Effect.void
				: Effect.gen(function* () {
						const label = yield* resolveCallLabel
						const end = yield* Clock.currentTimeNanos
						const metric: KvStoreMetric = { op, label, ms: elapsedMs(startNanos, end), scanned, hits }
						onMetric(metric)
					})
		const startClock = onMetric === undefined ? Effect.succeed(0n) : Clock.currentTimeNanos

		// ------------------------------------------------------------
		// Layout and identity
		// ------------------------------------------------------------

		// Refuses a newer layout; brings an older one to this code's, in place (`Migrations.ts`).
		yield* runKvMigrations(kv, prefix)

		const instanceId = yield* Effect.gen(function* () {
			const held = yield* backing("reading the instance id", () => kv.get(keys.instance))
			if (held !== undefined) return held
			// Minted from the fiber's Random: no `crypto` global needed.
			const bytes = yield* Effect.forEach(Array.from({ length: 16 }), () => Random.nextIntBetween(0, 255))
			const minted = bytes.map((b) => b.toString(16).padStart(2, "0")).join("")
			yield* backing("writing the instance id", () => kv.set(keys.instance, minted))
			return minted
		})
		const positionOf = seqPositionFor(instanceId)
		const boundsOf = (bounds: QueryBounds | undefined) => Effect.fromResult(sequenceBounds(bounds, instanceId))

		// ------------------------------------------------------------
		// The index, built from the backing
		// ------------------------------------------------------------

		const index = new EventIndex()
		const buildStart = yield* startClock
		const eventKeys = yield* backing("listing events", () => kv.keys(keys.eventPrefix))
		/** The `synced:` marks by event id, with their values (the hub sequence, layout 4). */
		const syncedMarks = new Map<string, string>()
		for (const key of yield* backing("listing sync marks", () => kv.keys(keys.syncedPrefix))) {
			const raw = yield* backing("reading a sync mark", () => kv.get(key))
			if (raw !== undefined) syncedMarks.set(key.slice(keys.syncedPrefix.length), raw)
		}
		/** The `verdict:` marks (`Layout.ts`), kept current from the listener like the index. */
		const verdicts = new Map<string, Verdict>()
		for (const key of yield* backing("listing verdict marks", () => kv.keys(keys.verdictPrefix))) {
			const raw = yield* backing("reading a verdict mark", () => kv.get(key))
			if (raw !== undefined) verdicts.set(key.slice(keys.verdictPrefix.length), JSON.parse(raw) as Verdict)
		}
		for (const key of eventKeys) {
			const raw = yield* backing("reading an event", () => kv.get(key))
			if (raw === undefined) continue
			const id = key.slice(keys.eventPrefix.length)
			const node = yield* Effect.try({
				try: () => decodeNode(id, raw, syncedMarks.get(id)),
				catch: (cause) =>
					new StoredRowUndecodable({ row: key, detail: `the record of ${id} is not an event: ${String(cause)}`, cause }),
			})
			index.admit(node)
		}
		const counter = Number((yield* backing("reading the counter", () => kv.get(keys.next))) ?? "1")
		if (Number.isFinite(counter) && counter > index.nextSequence) index.nextSequence = counter
		yield* emit("INDEX_BUILD", buildStart, eventKeys.length, index.byId.size)

		const pubsub = yield* PubSub.unbounded<Arrival>()
		const latestSequenceNumber = Effect.sync(() => index.head)

		/** Admits a node held in the backing, and tells subscribers when it is new here. */
		const admit = (node: EventNode): boolean => {
			if (!index.admit(node)) return false
			PubSub.publishUnsafe(pubsub, { id: node.id, sequence: node.sequenceNumber })
			return true
		}

		// Another handle over the same backing wrote or deleted an event, or
		// recorded a sync outcome: the index follows. This instance's own writes
		// come through here too, and are already admitted or admitted next
		// (`admit` and `replace` are idempotent).
		const stopListening = kv.listen((key) => {
			try {
				if (key.startsWith(keys.rewritePrefix)) {
					// Another handle swapped a rewrite in (`swap`): its aliases resolve here too.
					const raw = kv.get(key)
					if (raw !== undefined) admitRewrite(decodeStoredRewrite(raw))
					return
				}
				if (key.startsWith(keys.verdictPrefix)) {
					const raw = kv.get(key)
					const id = key.slice(keys.verdictPrefix.length)
					if (raw === undefined) verdicts.delete(id)
					else verdicts.set(id, JSON.parse(raw) as Verdict)
					return
				}
				if (key.startsWith(keys.syncedPrefix)) {
					const held = index.byId.get(key.slice(keys.syncedPrefix.length))
					const mark = kv.get(key)
					const synced = mark !== undefined
					const hubSeq = decodeSyncedMark(mark)
					if (held !== undefined && (held.isSynced !== synced || held.hubSeq !== hubSeq))
						index.replace([{ ...held, isSynced: synced, hubSeq }])
					return
				}
				if (!key.startsWith(keys.eventPrefix)) return
				const id = key.slice(keys.eventPrefix.length)
				const raw = kv.get(key)
				if (raw === undefined) {
					index.remove(new Set([id]))
					return
				}
				// A held event's record is never rewritten (its sync state is its mark).
				if (!index.byId.has(id)) admit(decodeNode(id, raw, kv.get(keys.synced(id))))
			} catch {
				// A record this build cannot read stays out of the index until the store reopens.
			}
		})
		yield* Effect.addFinalizer(() => Effect.sync(stopListening))

		/** One writer at a time: an append's conflict check and its write, a deletion, an insert. */
		const writePermit = yield* Semaphore.make(1)

		/**
		 * Writes `nodes` (parents first) and the counter, then admits them.
		 * With `setMany`, all or nothing. Without, each event in order, then
		 * the counter: a failure midway leaves a valid prefix (the events
		 * written so far, each with its parents), which the index admits before
		 * the write fails; a store opened later numbers after the prefix's
		 * highest event (see `Layout.ts`).
		 */
		const writeNodes = (
			nodes: ReadonlyArray<EventNode>,
			/** Sync marks written with the events (an import's authored states, BK01), after them without `setMany`. */
			marks: ReadonlyArray<KeyValueEntry> = []
		): Effect.Effect<void, StorageFailure> =>
			Effect.suspend(() => {
				if (nodes.length === 0) return Effect.void
				const next = String(Math.max(...nodes.map((node) => node.sequenceNumber)) + 1)
				const entries: Array<KeyValueEntry> = nodes.map((node) => [keys.event(node.id), encodeNode(node)])
				const setMany = kv.setMany
				if (setMany !== undefined) {
					return backing("writing a chain", () => setMany([...entries, ...marks, [keys.next, next]])).pipe(
						Effect.tap(() => Effect.sync(() => nodes.forEach(admit)))
					)
				}
				return Effect.forEach(
					entries,
					([key, value], i) =>
						backing("writing an event", () => kv.set(key, value)).pipe(
							Effect.tap(() => Effect.sync(() => admit(nodes[i]!)))
						),
					{ discard: true }
				).pipe(
					Effect.andThen(
						Effect.forEach(marks, ([key, value]) => backing("writing a sync mark", () => kv.set(key, value)), {
							discard: true,
						})
					),
					Effect.andThen(backing("writing the counter", () => kv.set(keys.next, next)))
				)
			}).pipe(
				Effect.tap(() =>
					onMetric === undefined
						? Effect.void
						: Effect.flatMap(startClock, (start) => emit("PUBLISH", start, 0, nodes.length))
				)
			)

		// ------------------------------------------------------------
		// Reads
		// ------------------------------------------------------------

		const matching = <R extends Reg>(
			filter: FilterExpr<R>,
			maxSequenceNumber?: number,
			fromSequenceNumber?: number
		): Effect.Effect<{ readonly nodes: ReadonlyArray<EventNode>; readonly scanned: number }, StorageFailure> =>
			Effect.try({
				try: () => {
					const matcher = filterMatcher(filter)
					const pool = candidates(index, filter)
					const nodes = pool.filter(
						(node) =>
							(fromSequenceNumber === undefined || node.sequenceNumber >= fromSequenceNumber) &&
							(maxSequenceNumber === undefined || node.sequenceNumber <= maxSequenceNumber) &&
							matcher(matchable(node))
					)
					return { nodes, scanned: pool.length }
				},
				catch: (cause) => storageFailureOf(cause, String(cause)),
			})

		const toStoredEvent = <R extends Reg, T extends keyof R["events"] & string>(
			node: EventNode
		): Effect.Effect<StoredEvent<R, T>> =>
			Result.match(decodeEventNode<R, T>(eventRegistry as never, node, positionOf), {
				onSuccess: Effect.succeed,
				onFailure: (undecodable) => Effect.die(undecodable.toDefect()),
			})

		const decodeOrReport = <T extends string>(node: EventNode, onUndecodable: OnUndecodable | undefined) =>
			reportUndecodable(decodeEventNode<Reg, T & keyof Reg["events"] & string>(eventRegistry, node, positionOf), onUndecodable)

		/** The stored event as is: added backlinks not yet derived. */
		const getByIdRaw = <R extends Reg, T extends keyof R["events"] & string>(
			id: string
		): Effect.Effect<StoredEvent<R, T>, EventNotFoundError | StorageFailure> =>
			Effect.suspend(() => {
				const node = index.byId.get(id)
				return node === undefined ? Effect.fail(new EventNotFoundError({ id })) : toStoredEvent<R, T>(node)
			})

		// Added backlinks (EventRegistry.addBacklink) are derived at read time
		// for events stored before them, from their causal past only.
		const migrator = yield* makeBacklinkMigrator(eventRegistry, { fetchRaw: (id) => getByIdRaw(id) })

		const getById = <R extends Reg, T extends keyof R["events"] & string>(
			id: string
		): Effect.Effect<StoredEvent<R, T>, EventNotFoundError | StorageFailure> =>
			getByIdRaw<R, T>(id).pipe(Effect.flatMap((node) => migrator.apply(node)))

		/** Stored events as rule checking reads them: added backlinks derived. */
		const agreementReader: PathAgreementReader<EventNotFoundError | StorageFailure> = {
			node: (id) =>
				getById(id).pipe(
					Effect.map((node) => ({
						id,
						tag: node.tag,
						backlinks: presentBacklinks(node.backlinks),
						backlinkPaths: index.byId.get(id)?.backlinkPaths ?? {},
						ancestorClosure: node.ancestors,
					}))
				),
			withTag: (ids, tag) => Effect.sync(() => ids.filter((id) => index.byId.get(id)?.tag === tag)),
		}

		/** A decoding read within inclusive sequence bounds: the store's own reads. */
		const querySeq = <R extends Reg, T extends keyof R["events"] & string, F extends FilterExpr<R, T>>(
			filter: F,
			maxSequenceNumber?: number,
			fromSequenceNumber?: number,
			readOptions?: QueryOptions,
			op: KvStoreOp = "QUERY_STREAM"
		): Effect.Effect<Stream.Stream<StoredEvent<Reg, TagsOfFilter<F>>, StorageFailure>, StorageFailure> =>
			Effect.gen(function* () {
				const start = yield* startClock
				const { nodes, scanned } = yield* matching(filter, maxSequenceNumber, fromSequenceNumber)
				yield* emit(op, start, scanned, nodes.length)
				return Stream.fromIterable(nodes).pipe(
					// A node that does not decode is reported and skipped when the
					// caller asks (`onUndecodable`); otherwise the read dies with
					// `StoredPayloadUndecodable`.
					Stream.mapEffect((node) => decodeOrReport<TagsOfFilter<F>>(node, readOptions?.onUndecodable)),
					Stream.filterMap(Filter.fromPredicateOption((node) => node)),
					Stream.mapEffect(migrator.apply)
				) as Stream.Stream<StoredEvent<Reg, TagsOfFilter<F>>, StorageFailure>
			})

		// One implementation of the unbounded and the bounded read; only the
		// bounded read fails with `PositionFromAnotherInstance`.
		const queryDecoded = <R extends Reg, T extends keyof R["events"] & string, F extends FilterExpr<R, T>>(
			filter: F,
			bounds?: QueryBounds,
			readOptions?: QueryOptions
		) => boundsOf(bounds).pipe(Effect.flatMap(({ to, from }) => querySeq<R, T, F>(filter, to, from, readOptions)))

		/** The events as stored: no payload decode, no backlink derivation. */
		const queryEncoded = <R extends Reg, T extends keyof R["events"] & string, F extends FilterExpr<R, T>>(
			filter: F,
			bounds?: QueryBounds
		): Effect.Effect<
			Stream.Stream<EncodedEventNode<TagsOfFilter<F>>, StorageFailure>,
			StorageFailure | PositionFromAnotherInstance
		> =>
			Effect.gen(function* () {
				const { to, from } = yield* boundsOf(bounds)
				const start = yield* startClock
				const { nodes, scanned } = yield* matching(filter, to, from)
				yield* emit("QUERY_STREAM", start, scanned, nodes.length)
				return Stream.fromIterable(nodes).pipe(
					Stream.map((node) => buildEncodedEventNode<TagsOfFilter<F>>(rawOf(node, positionOf), node.payload))
				)
			})

		const countMatching = (<R extends Reg, T extends keyof R["events"] & string, F extends FilterExpr<R, T>>(
			filter: F,
			bounds?: QueryBounds
		): Effect.Effect<number, StorageFailure | PositionFromAnotherInstance> =>
			Effect.gen(function* () {
				const { to, from } = yield* boundsOf(bounds)
				const start = yield* startClock
				const { nodes, scanned } = yield* matching(filter, to, from)
				yield* emit("QUERY_COUNT", start, scanned, nodes.length)
				return nodes.length
			})) as EventStoreService["count"]

		/** The head: its value when first pulled, then each new value. */
		const headChanges: Stream.Stream<number, StorageFailure> = Stream.unwrap(
			Effect.gen(function* () {
				// Attach, then read: a write in between repeats a value, never loses one.
				const subscription = yield* PubSub.subscribe(pubsub)
				const current = yield* latestSequenceNumber
				return Stream.make(current).pipe(
					Stream.concat(Stream.fromSubscription(subscription).pipe(Stream.map(() => index.head)))
				)
			})
		)

		const subscribe = <R extends Reg, T extends keyof R["events"] & string, Filters extends FilterExpr<R, T>>(
			filter: Filters,
			options?: SubscribeOptions
		) =>
			Effect.gen(function* () {
				// Attach, THEN read the cutoff. At or below the cutoff comes from the
				// backlog, above it from the subscription: no gap, no overlap.
				const subscription = yield* PubSub.subscribe(pubsub)
				const cutoff = yield* latestSequenceNumber
				const start = sequenceStart(options?.from, instanceId, cutoff)
				const until = options?.until
				const untilHeld = until !== undefined && index.byId.has(until)
				const matcher = filterMatcher(filter)

				const backlog =
					start >= cutoff
						? Stream.empty
						: Stream.unwrap(querySeq(filter, cutoff, start + 1, { onUndecodable: options?.onUndecodable }, "SUBSCRIBE"))

				const notified = Stream.fromEffectRepeat(PubSub.take(subscription)).pipe(
					Stream.filter((arrival) => arrival.sequence > cutoff)
				)
				const bounded = until === undefined ? notified : Stream.takeUntil(notified, (arrival) => arrival.id === until)
				const live = untilHeld
					? Stream.empty
					: bounded.pipe(
							Stream.map((arrival) => Option.fromNullishOr(index.byId.get(arrival.id))),
							Stream.filterMap(Filter.fromPredicateOption((node) => node)),
							Stream.filterEffect((node) =>
								Effect.try({ try: () => matcher(matchable(node)), catch: (cause) => storageFailureOf(cause, String(cause)) })
							),
							Stream.mapEffect((node) => decodeOrReport<TagsOfFilter<Filters>>(node, options?.onUndecodable)),
							Stream.filterMap(Filter.fromPredicateOption((node) => node)),
							Stream.mapEffect(migrator.apply)
						)

				return Stream.concat(backlog, live).pipe(
					Stream.map((event) => ({ event, position: event.stored.position }))
				)
			})

		const captureContext = function <const F extends Record<string, FilterExpr<Reg>>>(
			filters: F,
			options?: CaptureOptions<F>
		): Effect.Effect<ReadContext<Reg, F>, StorageFailure, never> {
			return Effect.gen(function* () {
				const maxSeq = yield* latestSequenceNumber
				// TS limitation: `Object.entries`/`Object.fromEntries` drop the
				// record's keys, so the per-key stream types are restated.
				const streams = (yield* Effect.all(
					Object.fromEntries(Object.entries(filters).map(([key, filter]) => [key, querySeq(filter, maxSeq, 0)]))
				)) as ReadContext<Reg, F>["streams"]
				return {
					streams,
					at: positionOf(maxSeq),
					filters,
					...(options?.advisory === undefined ? {} : { advisory: options.advisory }),
				}
			})
		}

		// ------------------------------------------------------------
		// Append
		// ------------------------------------------------------------

		/**
		 * Fails when an event one of the context's pinned filters would have
		 * read landed after its snapshot (`at`). The chain's own ids are left
		 * out, so a retry of an append that already landed does not conflict
		 * with itself.
		 */
		const checkConflicts = <F extends Record<string, FilterExpr<Reg>>>(
			context: ReadContext<Reg, F>,
			chainIds: ReadonlySet<string>
		): Effect.Effect<void, OptimisticLockError | PositionFromAnotherInstance> => {
			const at = positionSequence(context.at, instanceId)
			if (at._tag === "Failure") return Effect.fail(at.failure)
			const atSequence = at.success
			const latest = pinnedFilters<Reg>(context)
				.flatMap((filter) => {
					const matches = filterMatcher(filter)
					return candidates(index, filter).filter(
						(node) => node.sequenceNumber > atSequence && !chainIds.has(node.id) && matches(matchable(node))
					)
				})
				.reduce((max, node) => Math.max(max, node.sequenceNumber), 0)
			return latest > 0
				? Effect.fail(new OptimisticLockError({ expectedSequence: atSequence, actualSequence: latest }))
				: Effect.void
		}

		const append = <Defined extends Record<string, string>, Required extends Record<string, string>>(
			chain: AppendableChain<SealedEventRegistry, Defined, Required>,
			options?: AppendOptions
		): Effect.Effect<AppendResult<SealedEventRegistry, Defined>, AppendError> =>
			Effect.gen(function* () {
				const start = yield* startClock
				const now = yield* DateTime.now
				const context = options?.validatedAgainst as ReadContext<Reg> | undefined
				const conflicts = (ids: ReadonlyArray<string>) =>
					context === undefined ? Effect.void : checkConflicts(context, new Set(ids))
				const { events, ids: byName } = yield* planAppend(eventRegistry, chain, {
					now,
					seed: options?.seed,
					// Checked early so a stale context is reported before the chain's
					// other faults; the check that decides runs again under the permit.
					checkConflicts: conflicts,
					parents: (parentIds) =>
						Effect.sync(
							() =>
								new Map(
									parentIds.flatMap((id) => {
										const stored = index.byId.get(id)
										return stored === undefined
											? []
											: [[id, { tag: stored.tag, flatIds: stored.flatIds, backlinkPaths: stored.backlinkPaths }] as const]
									})
								)
						),
					backlinkPaths: true,
					derivePending: migrator.derivePending,
					agreements: agreementReader,
				})
				const ids = events.map((event) => event.id)

				// Under the permit: the conflict check, then the write. An id
				// already held is the same event by construction: skipped, no
				// number consumed.
				const { appended, lastSeq } = yield* writePermit.withPermits(1)(
					Effect.gen(function* () {
						yield* conflicts(ids)
						const written: Array<EventNode> = []
						const chainSequences: Array<number> = []
						let nextSequence = index.nextSequence
						for (const event of events) {
							const existing = index.byId.get(event.id) ?? written.find((node) => node.id === event.id)
							if (existing !== undefined) {
								chainSequences.push(existing.sequenceNumber)
								continue
							}
							const node: EventNode = {
								id: event.id,
								tag: event.tag,
								payload: event.encodedPayload,
								backlinks: event.backlinks,
								flatIds: event.ancestorClosure,
								backlinkPaths: event.backlinkPaths,
								sequenceNumber: nextSequence++,
								occurredAt: event.occurredAt,
								persistedAt: now,
								rev: event.rev,
								isReplicated: false,
								isSynced: false,
							}
							written.push(node)
							chainSequences.push(node.sequenceNumber)
						}
						yield* writeNodes(written)
						return {
							appended: written.map((node) => node.id),
							lastSeq: chainSequences.length > 0 ? Math.max(...chainSequences) : index.head,
						}
					})
				)
				yield* emit("APPEND", start, 0, appended.length)

				// Event ids are content-addressed strings; the brand is compile-time only.
				return {
					all: ids as unknown as ReadonlyArray<DistributedEventIdBrand<string>>,
					ids: byName as { readonly [K in keyof Defined & string]: DistributedEventIdBrand<Defined[K]> },
					appended: appended as unknown as ReadonlyArray<DistributedEventIdBrand<string>>,
					position: positionOf(lastSeq),
				} as AppendResult<SealedEventRegistry, Defined>
			})

		// ------------------------------------------------------------
		// Replicated events (SyncInbox)
		// ------------------------------------------------------------

		/**
		 * Inserts a chain of replicated events: `checkReplicatedChain` over the
		 * stored parents and the chain's earlier events, then one write of every
		 * event not already held (`setMany` when the backing has it), or nothing
		 * when one fails. Checked and written under the write permit.
		 */
		const insertReplicatedEvents = (
			events: ReadonlyArray<Parameters<StoreInstance["insertReplicatedEvent"]>[0]>,
			options?: Parameters<StoreInstance["insertReplicatedEvents"]>[1]
		): Effect.Effect<void, StorageFailure | ReplicatedEventRefused> =>
			events.length === 0
				? Effect.void
				: writePermit.withPermits(1)(
						Effect.gen(function* () {
							const now = yield* DateTime.now
							const stored = new Map<string, ReplicatedParent>()
							for (const parentId of parentIdsOf(events)) {
								const parent = index.byId.get(parentId)
								if (parent !== undefined) stored.set(parentId, { tag: parent.tag, flatIds: parent.flatIds })
							}
							const derived = checkReplicatedChain(eventRegistry, events, stored)
							if (Result.isFailure(derived)) return yield* Effect.fail(derived.failure)
							const seen = new Set<string>()
							const nodes: Array<EventNode> = []
							// Authored here, in its sync state, when an import says so (BK01): its marks.
							const marks: Array<KeyValueEntry> = []
							const marked = new Map<string, Verdict>()
							events.forEach((event, i) => {
								if (index.byId.has(event.id) || seen.has(event.id)) return
								seen.add(event.id)
								const authored = localOnly.has(event.tag) ? undefined : options?.authored?.get(event.id)
								const verdict: Verdict | undefined =
									authored?.state === "refused"
										? { outcome: "Refused", reason: authored.reason }
										: authored?.state === "quarantined"
											? { outcome: "Quarantined", reason: authored.reason }
											: authored?.state === "uploaded" && authored.flag !== undefined
												? { outcome: "Flagged", reason: authored.flag }
												: undefined
								// Its hub position unknown: not yet known to be backed up.
								if (authored?.state === "uploaded") marks.push([keys.synced(event.id), encodeSyncedMark(undefined)])
								if (verdict !== undefined) {
									marks.push([keys.verdict(event.id), JSON.stringify(verdict)])
									marked.set(event.id, verdict)
								}
								nodes.push({
									id: event.id,
									tag: event.tag,
									payload: event.payload,
									backlinks: event.backlinks as Record<string, string>,
									flatIds: derived.success[i]!,
									backlinkPaths: {},
									sequenceNumber: index.nextSequence + nodes.length,
									occurredAt: event.occurredAt,
									persistedAt: event.persistedAt ?? now,
									rev: event.rev,
									...(authored === undefined
										? { isReplicated: true, isSynced: true }
										: { isReplicated: false, isSynced: authored.state === "uploaded" }),
								})
							})
							yield* writeNodes(nodes, marks)
							for (const [id, verdict] of marked) verdicts.set(id, verdict)
						})
					)

		/** {@link insertReplicatedEvents} with one event. */
		const insertReplicatedEvent = (
			event: Parameters<StoreInstance["insertReplicatedEvent"]>[0]
		): Effect.Effect<void, StorageFailure | ReplicatedEventRefused> => insertReplicatedEvents([event])

		const replicateFromRemote = (eventId: string) =>
			replicateShared(
				{
					has: (id) =>
						Effect.sync(() =>
							Option.map(
								Option.fromNullishOr(index.byId.get(id)),
								(node) =>
									({
										id: node.id,
										tag: node.tag,
										payload: node.payload,
										occurredAt: node.occurredAt,
										persistedAt: node.persistedAt,
										backlinks: node.backlinks,
										...(node.rev === undefined ? {} : { rev: node.rev }),
									}) as Parameters<StoreInstance["insertReplicatedEvent"]>[0]
							)
						),
					insertReplicated: insertReplicatedEvent,
				},
				eventId
			)

		// ------------------------------------------------------------
		// Deletion (Prunable)
		// ------------------------------------------------------------

		/**
		 * Checked and deleted under the permit. The keys go descendants first
		 * (`descendantsFirst`), so a failure midway leaves no event whose parent
		 * is gone; the events deleted by then leave the index before the call
		 * fails.
		 */
		const deleteEvents = (eventIds: ReadonlyArray<string>): Effect.Effect<number, EventDeletionRefused | StorageFailure> =>
			writePermit.withPermits(1)(
				Effect.gen(function* () {
					const start = yield* startClock
					const deleting = new Set(eventIds)
					const found = [...deleting].flatMap((id) => {
						const node = index.byId.get(id)
						return node === undefined ? [] : [node]
					})
					const withDescendants = new Set(
						index.inSequence
							.filter((node) => !deleting.has(node.id))
							.flatMap((node) => node.flatIds.filter((id) => deleting.has(id)))
					)
					const watermark = (yield* readWatermark)?.seq
					const refusal = refusalOf(
						found.map((node) => ({
							id: node.id,
							tag: node.tag,
							pending: isPending({ ...node, verdict: unsyncedVerdict(verdicts.get(node.id)) }, localOnly),
							aboveWatermark: aboveBackupWatermark(node, localOnly, watermark),
							backlinks: Object.values(node.backlinks),
						})),
						withDescendants,
						negating
					)
					if (refusal !== null) return yield* Effect.fail(refusal)
					const deleted = new Set<string>()
					yield* Effect.forEach(
						descendantsFirst(found),
						(node) =>
							// The event, then its mark: a mark left behind is ignored (and true: the hub holds that id).
							backing("deleting an event", () => kv.delete(keys.event(node.id))).pipe(
								Effect.tap(() => Effect.ignore(backing("deleting a sync mark", () => kv.delete(keys.synced(node.id))))),
								Effect.tap(() =>
									verdicts.has(node.id)
										? Effect.ignore(backing("deleting a verdict mark", () => kv.delete(keys.verdict(node.id)))).pipe(
												Effect.tap(() => Effect.sync(() => verdicts.delete(node.id)))
											)
										: Effect.void
								),
								Effect.tap(() => Effect.sync(() => deleted.add(node.id)))
							),
						{ discard: true }
					).pipe(Effect.ensuring(Effect.sync(() => index.remove(deleted))))
					yield* emit("DELETE", start, index.inSequence.length, found.length)
					return found.length
				})
			)

		// ------------------------------------------------------------
		// The alias table (AliasTable, RW02)
		// ------------------------------------------------------------

		/** The rewrites swapped in, oldest first, with their aliases; read when the store opens. */
		const rewriteLog: Array<StoredRewrite> = []
		/** Each aliased id's newest alias. */
		const newestAlias = new Map<string, string>()
		const admitRewrite = (stored: StoredRewrite) => {
			if (rewriteLog.some((held) => held.record.id === stored.record.id)) return
			rewriteLog.push(stored)
			for (const [oldId, newId] of stored.pairs) newestAlias.set(oldId, newId)
		}
		for (const key of [...(yield* backing("listing rewrites", () => kv.keys(keys.rewritePrefix)))].sort()) {
			const raw = yield* backing("reading a rewrite", () => kv.get(key))
			if (raw === undefined) continue
			admitRewrite(
				yield* Effect.try({
					try: () => decodeStoredRewrite(raw),
					catch: (cause) =>
						new StoredRowUndecodable({ row: key, detail: `not a rewrite record: ${String(cause)}`, cause }),
				})
			)
		}

		/**
		 * Under the permit, in an order a crash midway leaves readable: the new
		 * events (each with the sync state of the event it replaces) and their
		 * marks, then the replaced events, descendants first, then the
		 * rewrite's record. Until the record is written the rewrite is not
		 * recorded, so `swap` with the same id runs again and finishes it.
		 */
		const swap = (rewrite: SwapRequest): Effect.Effect<SwapResult, StorageFailure | ReplicatedEventRefused> =>
			writePermit.withPermits(1)(
				Effect.gen(function* () {
					const recorded = rewriteLog.find((held) => held.record.id === rewrite.id)
					if (recorded !== undefined) return { record: recorded.record, applied: false, inserted: 0, removed: 0 }
					const now = yield* DateTime.now
					const steps = swapSteps(rewrite, (id) => index.byId.has(id))
					const stored = new Map<string, ReplicatedParent>()
					for (const parentId of parentIdsOf(steps.insert)) {
						const parent = index.byId.get(parentId)
						if (parent !== undefined) stored.set(parentId, { tag: parent.tag, flatIds: parent.flatIds })
					}
					const derived = checkReplicatedChain(eventRegistry, steps.insert, stored)
					if (Result.isFailure(derived)) return yield* Effect.fail(derived.failure)
					const marks: Array<KeyValueEntry> = []
					const nodes = steps.insert.map((event, i): EventNode => {
						const fromId = steps.inherits.get(event.id)
						const replaced = fromId === undefined ? undefined : index.byId.get(fromId)
						if (replaced !== undefined && !replaced.isReplicated) {
							if (replaced.isSynced) marks.push([keys.synced(event.id), "1"])
							const verdict = verdicts.get(replaced.id)
							if (verdict !== undefined) marks.push([keys.verdict(event.id), JSON.stringify(verdict)])
						}
						return {
							id: event.id,
							tag: event.tag,
							payload: event.payload,
							backlinks: event.backlinks as Record<string, string>,
							flatIds: derived.success[i]!,
							backlinkPaths: {},
							sequenceNumber: index.nextSequence + i,
							occurredAt: event.occurredAt,
							persistedAt: event.persistedAt ?? now,
							rev: event.rev,
							isReplicated: replaced?.isReplicated ?? true,
							isSynced: replaced?.isSynced ?? true,
						}
					})
					// Marks first: a new event is never seen without its sync state.
					yield* Effect.forEach(marks, ([key, value]) => backing("writing a sync mark", () => kv.set(key, value)), {
						discard: true,
					})
					for (const [key, value] of marks) {
						if (key.startsWith(keys.verdictPrefix)) verdicts.set(key.slice(keys.verdictPrefix.length), JSON.parse(value) as Verdict)
					}
					yield* writeNodes(nodes)
					const removing = steps.remove.flatMap((id) => {
						const node = index.byId.get(id)
						return node === undefined ? [] : [node]
					})
					const removed = new Set<string>()
					yield* Effect.forEach(
						descendantsFirst(removing),
						(node) =>
							backing("deleting a replaced event", () => kv.delete(keys.event(node.id))).pipe(
								Effect.tap(() => Effect.ignore(backing("deleting a sync mark", () => kv.delete(keys.synced(node.id))))),
								Effect.tap(() =>
									Effect.ignore(backing("deleting a verdict mark", () => kv.delete(keys.verdict(node.id)))).pipe(
										Effect.tap(() => Effect.sync(() => verdicts.delete(node.id)))
									)
								),
								Effect.tap(() => Effect.sync(() => removed.add(node.id)))
							),
						{ discard: true }
					).pipe(Effect.ensuring(Effect.sync(() => index.remove(removed))))
					const record: RewriteRecord = {
						id: rewrite.id,
						transform: rewrite.transform,
						appliedAt: rewrite.appliedAt,
						aliases: steps.aliases.length,
					}
					const entry: StoredRewrite = { record, pairs: steps.aliases }
					yield* backing("writing a rewrite record", () =>
						kv.set(keys.rewrite(rewriteLog.length + 1), encodeStoredRewrite(entry))
					)
					admitRewrite(entry)
					return { record, applied: true, inserted: nodes.length, removed: removed.size }
				})
			)

		const aliasTable: AliasTable["Service"] = {
			resolve: followAliases((id) => Effect.sync(() => Option.fromUndefinedOr(newestAlias.get(id)))),
			rewrites: () => Effect.sync(() => rewriteLog.map((held) => held.record)),
			aliasesOf: (rewriteId) =>
				Effect.sync(() => rewriteLog.find((held) => held.record.id === rewriteId)?.pairs ?? []),
			swap,
		}

		// ------------------------------------------------------------
		// The outbound queue (SyncQueue, SyncStatus)
		// ------------------------------------------------------------

		/**
		 * What `syncStateOf` reads besides the event: the local-only tags and
		 * the recorded verdicts. Nothing is parked: a refused or quarantined
		 * event is its own state, and what descends from it is sent and judged
		 * by the hub on its own.
		 */
		const syncContext: SyncStateContext = { localOnly, parked: new Set(), verdicts }

		/**
		 * The pending events (`syncStateOf`), as chains. The window and the
		 * budget count causal components before any chain is built
		 * (`budgetBy: "component"`), so a long backlog costs the batch, not the
		 * backlog.
		 */
		const getPendingChains = (
			origin: string,
			options?: PendingChainsOptions
		): Effect.Effect<ReadonlyArray<EventChain>, StorageFailure> =>
			Effect.gen(function* () {
				const all = pendingNodes(index.inSequence, syncContext)
				const filter = options?.filter
				// As a read evaluates it: a predicate that throws fails.
				const pending =
					filter === undefined
						? all
						: yield* Effect.try({
								try: () => {
									const matcher = filterMatcher(filter)
									return closeOverPendingAncestors(
										all,
										(node) => node.id,
										(node) => node.flatIds,
										(node) => matcher(matchable(node))
									)
								},
								catch: (cause) => storageFailureOf(cause, String(cause)),
							})
				return yield* buildPendingChains(
					pending.map(
						(node) =>
							({
								id: node.id,
								tag: node.tag,
								payload: node.payload,
								backlinks: node.backlinks,
								occurredAt: node.occurredAt,
								...(node.rev === undefined ? {} : { rev: node.rev }),
							}) as PersistedEvent
					),
					{ ...options, origin, budgetBy: "component" }
				)
			})

		/**
		 * `Synced`: the events held here, authored here, not local-only and not
		 * yet synced get their `synced:` marks, and the store its hub token;
		 * then any `verdict:` marks they had go (a `synced:` mark outranks
		 * one, so a failure before that changes nothing read). `Refused` and
		 * `Quarantined`: such events not yet synced get `verdict:` marks. The
		 * writes go in one `setMany` (none is recorded when it throws).
		 * Without `setMany`, one `set` each: a failure midway leaves the events
		 * written so far recorded and the rest pending, which a retry of the
		 * same outcome completes. Under the write permit, so no append or
		 * deletion interleaves.
		 */
		const recordSyncOutcome: StoreInstance["recordSyncOutcome"] = (eventIds, outcome) =>
			writePermit.withPermits(1)(
				Effect.gen(function* () {
					const held = [...new Set(eventIds)].flatMap((id) => {
						const node = index.byId.get(id)
						return node === undefined || node.isReplicated || node.isSynced || localOnly.has(node.tag)
							? []
							: [node]
					})
					const hubSeq =
						outcome._tag === "Synced" && outcome.token !== undefined
							? hubSequenceOf(outcome.token.position)
							: undefined
					const synced =
						outcome._tag === "Synced" ? held.map((node) => ({ ...node, isSynced: true, hubSeq })) : []
					const verdict: Verdict | undefined =
						outcome._tag === "Synced" ? undefined : { outcome: outcome._tag, reason: outcome.reason }
					// The hub's flag on the synced events, kept as a `Flagged` verdict mark.
					const flag: Verdict | undefined =
						outcome._tag === "Synced" && outcome.flag !== undefined
							? { outcome: "Flagged", reason: outcome.flag }
							: undefined
					const entries: Array<KeyValueEntry> =
						verdict === undefined
							? synced.map((node) => [keys.synced(node.id), encodeSyncedMark(hubSeq)])
							: held.map((node) => [keys.verdict(node.id), JSON.stringify(verdict)])
					if (flag !== undefined) for (const node of synced) entries.push([keys.verdict(node.id), JSON.stringify(flag)])
					/** What the index and the verdicts learn once entry `i` is written. */
					const apply = (i: number) => {
						const node = held[i]!
						if (verdict === undefined) index.replace([synced[i]!])
						else verdicts.set(node.id, verdict)
					}
					if (outcome._tag === "Synced" && outcome.token !== undefined) {
						entries.push([keys.hubToken, JSON.stringify(Schema.encodeSync(HubCommitTokenSchema)(outcome.token))])
					}
					if (entries.length > 0) {
						const setMany = kv.setMany
						if (setMany !== undefined) {
							yield* backing("recording a sync outcome", () => setMany(entries))
							held.forEach((_, i) => apply(i))
						} else {
							yield* Effect.forEach(
								entries,
								([key, value], i) =>
									backing("recording a sync outcome", () => kv.set(key, value)).pipe(
										Effect.tap(() => Effect.sync(() => (i < held.length ? apply(i) : undefined)))
									),
								{ discard: true }
							)
						}
					}
					if (flag !== undefined) for (const node of synced) verdicts.set(node.id, flag)
					// A synced event's verdict mark, if any, is now outranked: drop it
					// (a flagged one's was just replaced by its flag).
					for (const node of synced) {
						if (flag !== undefined || !verdicts.has(node.id)) continue
						yield* backing("dropping a verdict mark", () => kv.delete(keys.verdict(node.id)))
						verdicts.delete(node.id)
					}
				})
			)

		/** The last hub token recorded (`meta:hubToken`). */
		const hubToken: StoreInstance["hubToken"] = () =>
			backing("reading the hub token", () => kv.get(keys.hubToken)).pipe(
				Effect.flatMap((raw) =>
					raw === undefined
						? Effect.succeed(Option.none())
						: Effect.try({
								try: () => Option.some(Schema.decodeUnknownSync(HubCommitTokenSchema)(JSON.parse(raw))),
								catch: (cause) =>
									new StoredRowUndecodable({ row: keys.hubToken, detail: "the hub token does not decode", cause }),
							}).pipe(Effect.orDie)
				)
			)

		/** `meta:backupWatermark`'s value (`Layout.ts`, layout 4). */
		interface RecordedWatermark {
			readonly hubInstance: string
			readonly backupSafe: string
			readonly seq: number
		}

		/** The watermark last recorded, or `undefined`. */
		const readWatermark: Effect.Effect<RecordedWatermark | undefined, StorageFailure> = backing(
			"reading the backup watermark",
			() => {
				const raw = kv.get(keys.backupWatermark)
				return raw === undefined ? undefined : (JSON.parse(raw) as RecordedWatermark)
			}
		)

		/**
		 * `SyncWatermark.recordWatermark`, under the write permit. On a restore
		 * the marks change first (one `setMany` when the backing has it: the
		 * kept events' marks rewritten to 0, the others' deleted), then the
		 * watermark: a failure midway leaves the old watermark, and a retry
		 * redoes what is left.
		 */
		const recordWatermark = (watermark: HubWatermark): Effect.Effect<number, StorageFailure> =>
			writePermit.withPermits(1)(
				Effect.gen(function* () {
					const seq = hubSequenceOf(watermark.backupSafe) ?? 0
					const next: RecordedWatermark = { hubInstance: watermark.hubInstance, backupSafe: watermark.backupSafe, seq }
					const write = backing("recording the backup watermark", () =>
						kv.set(keys.backupWatermark, JSON.stringify(next))
					)
					const recorded = yield* readWatermark
					if (recorded !== undefined && recorded.hubInstance === watermark.hubInstance) {
						if (seq > recorded.seq) yield* write
						return 0
					}
					if (recorded === undefined) {
						yield* write
						return 0
					}
					const own = index.inSequence.filter(
						(node) => !node.isReplicated && node.isSynced && !localOnly.has(node.tag)
					)
					const kept = own.filter((node) => node.hubSeq !== undefined && node.hubSeq <= recorded.seq)
					const reoffered = own.filter((node) => !(node.hubSeq !== undefined && node.hubSeq <= recorded.seq))
					const rewrites: Array<KeyValueEntry> = kept
						.filter((node) => node.hubSeq !== 0)
						.map((node) => [keys.synced(node.id), encodeSyncedMark(0)])
					const setMany = kv.setMany
					if (setMany !== undefined && rewrites.length > 0) {
						yield* backing("keeping marks below the watermark", () => setMany(rewrites))
					} else {
						yield* Effect.forEach(
							rewrites,
							([key, value]) => backing("keeping a mark below the watermark", () => kv.set(key, value)),
							{ discard: true }
						)
					}
					index.replace(kept.filter((node) => node.hubSeq !== 0).map((node) => ({ ...node, hubSeq: 0 })))
					yield* Effect.forEach(
						reoffered,
						(node) =>
							backing("offering an event again", () => kv.delete(keys.synced(node.id))).pipe(
								Effect.tap(() =>
									Effect.sync(() => index.replace([{ ...node, isSynced: false, hubSeq: undefined }]))
								)
							),
						{ discard: true }
					)
					yield* write
					return reoffered.length
				})
			)

		/** Counted from the index alone: no payload is read. */
		const syncProgress = (): Effect.Effect<ReadonlyArray<LocalTagStats>, StorageFailure> =>
			Effect.sync(() => syncProgressOf(index.inSequence, syncContext))

		const instance: StoreInstance = {
			registry: eventRegistry,
			layout: { version: KV_LAYOUT_VERSION, idFormat: ID_FORMAT_VERSION },
			head: { current: latestSequenceNumber, changes: headChanges },
			// The sync state of every event authored here, local-only ones aside (BK01).
			authoredStates: () =>
				Effect.sync(() => {
					const states = new Map<string, AuthoredSyncState>()
					for (const node of index.inSequence) {
						if (node.isReplicated || localOnly.has(node.tag)) continue
						const verdict = verdicts.get(node.id)
						states.set(
							node.id,
							node.isSynced
								? verdict?.outcome === "Flagged"
									? { state: "uploaded", flag: verdict.reason }
									: { state: "uploaded" }
								: verdict?.outcome === "Refused"
									? { state: "refused", reason: verdict.reason }
									: verdict?.outcome === "Quarantined"
										? { state: "quarantined", reason: verdict.reason }
										: { state: "pending" }
						)
					}
					return states as ReadonlyMap<string, AuthoredSyncState>
				}),
			// No read delivers these; the export refuses while any is held (BK01), projectors name them.
			unregisteredTagsBetween: (after: number, upTo: number) =>
				Effect.sync(() =>
					unregisteredTagCounts(eventRegistry, index.byTag.keys(), (tag) => index.byTag.get(tag) ?? [], after, upTo)
				),
			getById: getByIdWithTag(getById, aliasTable.resolve),
			query: queryOf(queryDecoded, queryEncoded),
			count: countMatching,
			subscribe,
			captureContext,
			append,
			insertReplicatedEvent,
			insertReplicatedEvents,
			replicateFromRemote,
			deleteEvents,
			getPendingChains,
			recordSyncOutcome,
			hubToken,
			syncProgress,
			aliasTable,
			syncWatermark: {
				recordWatermark,
				watermark: () =>
					Effect.map(readWatermark, (recorded) =>
						recorded === undefined
							? Option.none()
							: Option.some({
									hubInstance: recorded.hubInstance,
									backupSafe: recorded.backupSafe as Position,
								})
					),
			},
			deviceLedger: deviceLedgerOver({
				read: (origin) => backing("reading a device record", () => kv.get(keys.device(origin))),
				write: (origin, record) => backing("writing a device record", () => kv.set(keys.device(origin), record)),
				list: () =>
					backing("listing device records", () =>
						kv.keys(keys.devicePrefix).flatMap((key) => {
							const record = kv.get(key)
							return record === undefined ? [] : [[key.slice(keys.devicePrefix.length), record] as const]
						})
					),
			}),
			quarantine: quarantineOver({
				read: (id) => backing("reading a quarantined event", () => kv.get(keys.quarantine(id))),
				write: (id, record) => backing("quarantining an event", () => kv.set(keys.quarantine(id), record)),
				remove: (id) =>
					backing("releasing a quarantined event", () => void kv.delete(keys.quarantine(id))),
				all: () =>
					backing("listing quarantined events", () =>
						kv.keys(keys.quarantinePrefix).flatMap((key) => {
							const raw = kv.get(key)
							return raw === undefined ? [] : [raw]
						})
					),
			}),
		}
		return instance
	}).pipe(Effect.withSpan("causalog.kv.client.make", { root: true }))
