/**
 * StreamState is what a device remembers about the selections it pulls: a
 * watermark per seed (when it last converged, and the remote's count then),
 * which the `Replicator`'s probe compares against, and a record per selection,
 * its last probe and the last runs that moved events.
 *
 * ```ts
 * import { DateTime, Effect } from "effect"
 * import { ReplicationStream, StreamState } from "@causalog/sync/device"
 *
 * declare const scans: ReplicationStream.ReplicationStreamDescriptor
 *
 * // Whether the selection converged within the last 5 minutes, so its probe can wait.
 * export const fresh = Effect.gen(function* () {
 *   const state = yield* (yield* StreamState.StreamStateStore).get(scans)
 *   return StreamState.isFresh(state, yield* DateTime.now, "5 minutes")
 * })
 *
 * // In memory; a device that keeps its state across restarts takes StreamState.layerKv over its backing.
 * export const state = StreamState.layerMemory
 * ```
 *
 * The `Replicator` requires a {@link StreamStateStore}: {@link layerMemory} for
 * a device that keeps no state across restarts (each restart then probes every
 * selection once), or {@link layerKv} over the device's key-value backing
 * (`streamStateBacking(backing)` of `@causalog/kv`), so a restart while offline
 * can still serve what converged before. A selection no seed of which has
 * converged reads as {@link isCold}; one whose definition gained seeds lists
 * them in {@link unconfirmedSeeds}. The state is the device store's own, never
 * in an event's hash: it lives beside the events it describes, and goes with
 * them.
 *
 * @module
 *
 * @since 0.1.0
 * @experimental
 */
import {
	Array as Arr,
	Context,
	DateTime,
	Duration,
	Effect,
	HashMap,
	Layer,
	Option,
	pipe,
	Record,
	Schema as S,
} from "effect"

import { deriveSeedKey } from "./ReplicationStream.js"

import type { StreamStateKV } from "causalog/sync-ports"

import type { ReplicationStreamDescriptor, StreamKey } from "./ReplicationStream.js"
import type { RemoteCounts, RunStats } from "./Replicator.js"

/**
 * How many transferring runs to keep per selection.
 *
 * @since 0.1.0
 * @experimental
 */
export const RUN_HISTORY_LIMIT = 20

/**
 * One run that moved events. Its `duration` is a `Duration`, stored as
 * `durationMs`, in milliseconds, the form every device has stored.
 *
 * @since 0.1.0
 * @experimental
 */
export const RunRecordSchema = S.Struct({
	at: S.DateTimeUtcFromString,
	seedsSeen: S.Number,
	ancestorsSeen: S.Number,
	fetched: S.Number,
	duration: S.DurationFromMillis,
}).pipe(S.encodeKeys({ duration: "durationMs" }))

/**
 * One run that moved events, as {@link RunRecordSchema} decodes it.
 *
 * @since 0.1.0
 * @experimental
 */
export type RunRecord = typeof RunRecordSchema.Type

/**
 * What is known about one seed: when it last agreed with the remote, and at what size.
 *
 * @since 0.1.0
 * @experimental
 */
export const SeedWatermarkSchema = S.Struct({
	convergedAt: S.DateTimeUtcFromString,
	/** The remote's cardinality for this seed at `convergedAt` — what the probe compares against. */
	remoteCount: S.Number,
})

/**
 * One seed's watermark, as {@link SeedWatermarkSchema} decodes it.
 *
 * @since 0.1.0
 * @experimental
 */
export type SeedWatermark = typeof SeedWatermarkSchema.Type

/**
 * The per-selection record: observability only. The watermark lives per seed.
 *
 * @since 0.1.0
 * @experimental
 */
export const StreamStateSchema = S.Struct({
	key: S.String,
	lastProbeAt: S.optional(S.DateTimeUtcFromString),
	/** Newest first, capped at {@link RUN_HISTORY_LIMIT}. */
	runs: S.Array(RunRecordSchema),
})

/**
 * A selection's record, as {@link StreamStateSchema} decodes it.
 *
 * @since 0.1.0
 * @experimental
 */
export type StreamState = typeof StreamStateSchema.Type

/**
 * The record of a selection nothing is known about yet: no probe, no runs.
 *
 * **Example** (The record of a selection never probed)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Model } from "causalog"
 * import { ReplicationStream, StreamState } from "@causalog/sync/device"
 * import { library } from "./library.js"
 *
 * const { Filter } = Model.kit(library)
 * const books = ReplicationStream.constant("books", [Filter.tag("BookAdded")])
 *
 * export const record = StreamState.emptyStreamState(books.key) // { key, runs: [] }
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const emptyStreamState = (key: StreamKey): StreamState => ({
	key,
	runs: [],
})

/**
 * One selection as the store currently sees it: its own record, plus the
 * watermarks of whichever of its seeds have converged at least once.
 *
 * @since 0.1.0
 * @experimental
 */
export interface SelectionState {
	readonly key: StreamKey
	readonly lastProbeAt: Option.Option<DateTime.Utc>
	readonly runs: ReadonlyArray<RunRecord>
	/** Every seed the selection names, converged or not. */
	readonly seedKeys: ReadonlyArray<string>
	/** The seeds that have converged at least once. */
	readonly converged: HashMap.HashMap<string, SeedWatermark>
}

// ============================================================================
// Reading a selection's state
// ============================================================================

/**
 * No seed has ever converged — nothing of this selection is known to be local.
 *
 * The one state in which an unreachable remote has to be fatal: there is no
 * closure to fall back on. Anything short of it is a device that can work.
 *
 * **Example** (Whether anything of a selection is local)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Model } from "causalog"
 * import { ReplicationStream, StreamState } from "@causalog/sync/device"
 * import { library } from "./library.js"
 *
 * const { Filter } = Model.kit(library)
 * const books = ReplicationStream.constant("books", [Filter.tag("BookAdded")])
 *
 * export const cold = Effect.gen(function* () {
 *   const state = yield* (yield* StreamState.StreamStateStore).get(books)
 *   return StreamState.isCold(state) // true until a run converges one of its seeds
 * }).pipe(Effect.provide(StreamState.layerMemory))
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const isCold = (state: SelectionState): boolean => HashMap.isEmpty(state.converged)

/**
 * The seeds that have never converged — what a `stale` selection may be missing.
 *
 * **Example** (The seeds a stale selection may be missing)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Model } from "causalog"
 * import { ReplicationStream, StreamState } from "@causalog/sync/device"
 * import { library } from "./library.js"
 *
 * const { Filter } = Model.kit(library)
 * const books = ReplicationStream.constant("books", [Filter.tag("BookAdded")])
 *
 * export const missing = Effect.gen(function* () {
 *   const state = yield* (yield* StreamState.StreamStateStore).get(books)
 *   return StreamState.unconfirmedSeeds(state) // the seed keys that never converged
 * }).pipe(Effect.provide(StreamState.layerMemory))
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const unconfirmedSeeds = (state: SelectionState): ReadonlyArray<string> =>
	Arr.filter(state.seedKeys, (key) => !HashMap.has(state.converged, key))

/**
 * The oldest convergence among the seeds that have one.
 *
 * The honest "as of" for a selection served stale: nothing it holds is known to be
 * newer than this.
 *
 * **Example** (What a stale selection is as of)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Model } from "causalog"
 * import { ReplicationStream, StreamState } from "@causalog/sync/device"
 * import { library } from "./library.js"
 *
 * const { Filter } = Model.kit(library)
 * const books = ReplicationStream.constant("books", [Filter.tag("BookAdded")])
 *
 * export const asOf = Effect.gen(function* () {
 *   const state = yield* (yield* StreamState.StreamStateStore).get(books)
 *   return StreamState.oldestSeedConvergedAt(state) // Option<DateTime.Utc>, none while cold
 * }).pipe(Effect.provide(StreamState.layerMemory))
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const oldestSeedConvergedAt = (state: SelectionState): Option.Option<DateTime.Utc> =>
	Arr.reduce(HashMap.toValues(state.converged), Option.none<DateTime.Utc>(), (oldest, watermark) =>
		Option.some(
			Option.match(oldest, {
				onNone: () => watermark.convergedAt,
				onSome: (at) => DateTime.min(at, watermark.convergedAt),
			})
		)
	)

/**
 * When the WHOLE selection last agreed with the remote — only defined once every
 * seed has converged, since a selection with an unconfirmed seed never has.
 *
 * **Example** (When the whole selection last agreed with the hub)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Model } from "causalog"
 * import { ReplicationStream, StreamState } from "@causalog/sync/device"
 * import { library } from "./library.js"
 *
 * const { Filter } = Model.kit(library)
 * const books = ReplicationStream.constant("books", [Filter.tag("BookAdded")])
 *
 * export const converged = Effect.gen(function* () {
 *   const state = yield* (yield* StreamState.StreamStateStore).get(books)
 *   return StreamState.convergedAt(state) // Option<DateTime.Utc>, none while a seed is unconfirmed
 * }).pipe(Effect.provide(StreamState.layerMemory))
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const convergedAt = (state: SelectionState): Option.Option<DateTime.Utc> =>
	Arr.isReadonlyArrayEmpty(unconfirmedSeeds(state)) ? oldestSeedConvergedAt(state) : Option.none()

/**
 * Is a selection's last convergence younger than `ttl` (a number is
 * milliseconds), recent enough to skip the liveness probe?
 *
 * Correctness never depends on this — a stale answer costs one probe, and an
 * unconfirmed seed reports "not fresh", which is the right fallback.
 *
 * **Example** (Skipping the probe of a selection that converged recently)
 *
 * ```ts
 * import { DateTime, Effect } from "effect"
 * import { Model } from "causalog"
 * import { ReplicationStream, StreamState } from "@causalog/sync/device"
 * import { library } from "./library.js"
 *
 * const { Filter } = Model.kit(library)
 * const books = ReplicationStream.constant("books", [Filter.tag("BookAdded")])
 *
 * export const fresh = Effect.gen(function* () {
 *   const state = yield* (yield* StreamState.StreamStateStore).get(books)
 *   return StreamState.isFresh(state, yield* DateTime.now, "5 minutes") // false until it converges
 * }).pipe(Effect.provide(StreamState.layerMemory))
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const isFresh = (state: SelectionState, now: DateTime.Utc, ttl: Duration.Input): boolean =>
	Option.match(convergedAt(state), {
		onNone: () => false,
		onSome: (at) =>
			DateTime.toEpochMillis(now) - DateTime.toEpochMillis(at) < Duration.toMillis(Duration.fromInputUnsafe(ttl)),
	})

/**
 * The counts to probe against. `undefined` when no seed is known, which the
 * probe reads as stale; a seed absent from a partial record reads as grown,
 * so a selection with an unconfirmed seed always runs.
 *
 * **Example** (The counts the probe compares the hub's against)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Model } from "causalog"
 * import { ReplicationStream, StreamState } from "@causalog/sync/device"
 * import { library } from "./library.js"
 *
 * const { Filter } = Model.kit(library)
 * const books = ReplicationStream.constant("books", [Filter.tag("BookAdded")])
 *
 * export const counts = Effect.gen(function* () {
 *   const state = yield* (yield* StreamState.StreamStateStore).get(books)
 *   return StreamState.recordedCounts(state) // undefined while cold, else a count per seed key
 * }).pipe(Effect.provide(StreamState.layerMemory))
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const recordedCounts = (state: SelectionState): RemoteCounts | undefined =>
	isCold(state)
		? undefined
		: Record.fromEntries(
				Arr.map(HashMap.toEntries(state.converged), ([key, w]) => [key, w.remoteCount] as const)
			)

// ============================================================================
// The service
// ============================================================================

/**
 * Where the device keeps each selection's record and its seeds' watermarks.
 *
 * @since 0.1.0
 * @experimental
 */
export interface StreamStateStoreService {
	/**
	 * The selection's state as this store knows it. Never absent: a selection nothing is
	 * known about reads as {@link isCold}.
	 */
	readonly get: (descriptor: ReplicationStreamDescriptor) => Effect.Effect<SelectionState>

	/** Record a completed run: every seed it counted converged at `convergedAt`. */
	readonly recordRun: (stats: RunStats) => Effect.Effect<void>

	/** Note that we looked, whether or not anything had changed. */
	readonly recordProbe: (key: StreamKey, at: DateTime.Utc) => Effect.Effect<void>

	/**
	 * Convergence confirmed without a transfer — the remote had not grown.
	 *
	 * This advances each seed's `convergedAt` even though nothing moved, and it
	 * must: convergence is a statement about *agreement with the remote*, not
	 * about bytes. Recording it only on transfer would mean a selection where nothing
	 * ever changes never looks converged, so its freshness TTL would never
	 * refresh and it would re-probe forever.
	 *
	 * Only seeds that already have a watermark move. A seed that never converged
	 * has no count to confirm against, and inventing one would have the next
	 * probe compare the remote with a number nobody ever observed.
	 */
	readonly recordConfirmed: (
		descriptor: ReplicationStreamDescriptor,
		at: DateTime.Utc
	) => Effect.Effect<void>

	/**
	 * Where a seed's pull can resume: every event the seed matches below this
	 * cursor is local, with its closure. Written by the Replicator after each
	 * page it inserts, so an interrupted run keeps what it moved. A position in
	 * the remote's order, not a convergence claim — the watermark is that.
	 */
	readonly readCursor: (seedKey: string) => Effect.Effect<Option.Option<string>>
	readonly writeCursor: (seedKey: string, cursor: string) => Effect.Effect<void>

	/** Every selection record the store holds, for diagnostics. */
	readonly all: Effect.Effect<ReadonlyArray<StreamState>>

	/**
	 * Drop all state — selection records, seed watermarks and cursors.
	 *
	 * MUST be called whenever the underlying event store is purged or switched
	 * to a different user — see the namespacing rule above.
	 */
	readonly clear: Effect.Effect<void>
}

/**
 * The stream state store, as {@link layerMemory} or {@link layerKv} provides it.
 *
 * @since 0.1.0
 * @experimental
 */
export class StreamStateStore extends Context.Service<StreamStateStore, StreamStateStoreService>()(
	"causalog/StreamStateStore"
) {}

/**
 * Where records live. Both implementations are this plus {@link serviceOver},
 * so the durable store cannot drift from the one it is checked against.
 */
interface Backend {
	readonly readSelection: (key: StreamKey) => Option.Option<StreamState>
	readonly writeSelection: (state: StreamState) => void
	readonly readSeed: (seedKey: string) => Option.Option<SeedWatermark>
	readonly writeSeed: (seedKey: string, watermark: SeedWatermark) => void
	readonly readCursor: (seedKey: string) => Option.Option<string>
	readonly writeCursor: (seedKey: string, cursor: string) => void
	readonly selections: () => ReadonlyArray<StreamState>
	readonly clear: () => void
}

const serviceOver = (backend: Backend): StreamStateStoreService => {
	const updateSelection = (key: StreamKey, f: (s: StreamState) => StreamState) =>
		backend.writeSelection(f(Option.getOrElse(backend.readSelection(key), () => emptyStreamState(key))))

	return {
		get: (descriptor) =>
			Effect.sync(() => {
				const seedKeys = Arr.map(descriptor.seeds, deriveSeedKey)
				const selection = backend.readSelection(descriptor.key)
				return {
					key: descriptor.key,
					lastProbeAt: Option.flatMapNullishOr(selection, (s) => s.lastProbeAt),
					runs: Option.match(selection, {
						onNone: () => [],
						onSome: (s) => s.runs,
					}),
					seedKeys,
					converged: HashMap.fromIterable(
						Arr.flatMap(seedKeys, (key) =>
							Option.match(backend.readSeed(key), {
								onNone: () => [],
								onSome: (watermark) => [[key, watermark] as const],
							})
						)
					),
				} satisfies SelectionState
			}),

		recordRun: (stats) =>
			Effect.sync(() => {
				Arr.forEach(Record.toEntries(stats.remoteCounts), ([seedKey, remoteCount]) =>
					backend.writeSeed(seedKey, {
						convergedAt: stats.convergedAt,
						remoteCount,
					})
				)
				updateSelection(stats.streamKey, (s) => ({
					...s,
					lastProbeAt: stats.convergedAt,
					// Only runs that moved something are worth keeping; a no-op run is
					// already implied by the seeds' convergence advancing.
					runs:
						stats.fetched === 0
							? s.runs
							: pipe(
									s.runs,
									Arr.prepend({
										at: stats.convergedAt,
										seedsSeen: stats.seedsSeen,
										ancestorsSeen: stats.ancestorsSeen,
										fetched: stats.fetched,
										duration: stats.duration,
									}),
									Arr.take(RUN_HISTORY_LIMIT)
								),
				}))
			}),

		recordProbe: (key, at) =>
			Effect.sync(() => updateSelection(key, (s) => ({ ...s, lastProbeAt: at }))),

		recordConfirmed: (descriptor, at) =>
			Effect.sync(() => {
				Arr.forEach(Arr.map(descriptor.seeds, deriveSeedKey), (seedKey) =>
					Option.match(backend.readSeed(seedKey), {
						onNone: () => undefined,
						onSome: (watermark) => backend.writeSeed(seedKey, { ...watermark, convergedAt: at }),
					})
				)
				updateSelection(descriptor.key, (s) => ({ ...s, lastProbeAt: at }))
			}),

		readCursor: (seedKey) => Effect.sync(() => backend.readCursor(seedKey)),
		writeCursor: (seedKey, cursor) => Effect.sync(() => backend.writeCursor(seedKey, cursor)),

		all: Effect.sync(backend.selections),

		clear: Effect.sync(backend.clear),
	}
}

/**
 * The in-memory implementation.
 *
 * Not a placeholder: a device that keeps no state across restarts uses it,
 * and a durable implementation is checked against it.
 */
const makeMemoryStreamStateStore = Effect.sync(() => {
	let selections = HashMap.empty<StreamKey, StreamState>()
	let seeds = HashMap.empty<string, SeedWatermark>()
	let cursors = HashMap.empty<string, string>()

	return serviceOver({
		readSelection: (key) => HashMap.get(selections, key),
		writeSelection: (state) => {
			selections = HashMap.set(selections, state.key as StreamKey, state)
		},
		readSeed: (seedKey) => HashMap.get(seeds, seedKey),
		writeSeed: (seedKey, watermark) => {
			seeds = HashMap.set(seeds, seedKey, watermark)
		},
		readCursor: (seedKey) => HashMap.get(cursors, seedKey),
		writeCursor: (seedKey, cursor) => {
			cursors = HashMap.set(cursors, seedKey, cursor)
		},
		selections: () => HashMap.toValues(selections),
		clear: () => {
			selections = HashMap.empty()
			seeds = HashMap.empty()
			cursors = HashMap.empty()
		},
	})
})

// ============================================================================
// The persistent implementation
// ============================================================================

/**
 * Stream-state keys live under the store prefix, alongside the events.
 *
 * `ges:ss:<streamKey>` for selection records, `ges:sw:<seedKey>` for seed
 * watermarks and `ges:sc:<seedKey>` for seed cursors — deliberately in the *same* key space as `ges:e:` and `ges:m:`,
 * which is what makes the namespacing rule structural instead of a convention
 * someone has to remember. The watermark cannot outlive the database it
 * describes, because it is in it: clearing the store clears the watermark, and
 * a different user's store is a different file.
 */
const STREAM_STATE_PREFIX = "ges:ss:"
const SEED_WATERMARK_PREFIX = "ges:sw:"
const SEED_CURSOR_PREFIX = "ges:sc:"

const selectionKey = (key: StreamKey) => `${STREAM_STATE_PREFIX}${key}`
const seedKey = (key: string) => `${SEED_WATERMARK_PREFIX}${key}`
const cursorKey = (key: string) => `${SEED_CURSOR_PREFIX}${key}`

/**
 * A record this store cannot parse is treated as absent rather than fatal: the
 * only cost is a probe, and refusing to start because a cache entry changed
 * shape would be a self-inflicted outage.
 */
const parseAs =
	<A, I>(schema: S.Codec<A, I>) =>
	(raw: string): Option.Option<A> =>
		Option.flatMap(Option.liftThrowable(JSON.parse)(raw), S.decodeUnknownOption(schema))

const parseSelection = parseAs(StreamStateSchema)
const parseSeed = parseAs(SeedWatermarkSchema)
const encodeSelection = S.encodeSync(StreamStateSchema)
const encodeSeed = S.encodeSync(SeedWatermarkSchema)

/**
 * A durable {@link StreamStateStore} over a key-value store.
 *
 * What persistence buys is narrower than it looks, and worth stating so nobody
 * later mistakes it for correctness. Losing this costs **one probe per selection** —
 * an unconfirmed seed reports "not fresh", which is the safe direction. What it
 * genuinely buys is the offline case: a selection whose seeds have converged before
 * can serve its local closure and report `stale` rather than failing, and
 * without persistence an app restart while offline turns every such selection back
 * into a hard failure. The FR would be blocked because the process died, not
 * because anything changed.
 *
 * Reads and writes are synchronous, so there is no coherence window to reason
 * about — unlike the event index, nothing here is derived from a scan.
 */
const makeKVStreamStateStore = (kv: StreamStateKV) =>
	Effect.sync(
		(): StreamStateStoreService =>
			serviceOver({
			readSelection: (key) => Option.flatMap(kv.getString(selectionKey(key)), parseSelection),
			writeSelection: (state) =>
				kv.set(selectionKey(state.key as StreamKey), JSON.stringify(encodeSelection(state))),
			readSeed: (key) => Option.flatMap(kv.getString(seedKey(key)), parseSeed),
			writeSeed: (key, watermark) => kv.set(seedKey(key), JSON.stringify(encodeSeed(watermark))),
			readCursor: (key) => kv.getString(cursorKey(key)),
			writeCursor: (key, cursor) => kv.set(cursorKey(key), cursor),
			selections: () =>
				pipe(
					kv.getAllKeys(),
					Arr.filter((k: string) => k.startsWith(STREAM_STATE_PREFIX)),
					Arr.flatMap((k) => Option.toArray(Option.flatMap(kv.getString(k), parseSelection)))
				),
			clear: () =>
				Arr.forEach(
					Arr.filter(
						kv.getAllKeys(),
						(k) =>
							k.startsWith(STREAM_STATE_PREFIX) ||
							k.startsWith(SEED_WATERMARK_PREFIX) ||
							k.startsWith(SEED_CURSOR_PREFIX)
					),
					(k) => kv.remove(k)
				),
			})
	)

// ============================================================================
// Layers
// ============================================================================

/**
 * A {@link StreamStateStore} in memory, for the `Replicator`: for a test, or
 * a device that keeps no replication state across restarts (each restart
 * then probes every selection once, and a selection that converged before
 * reads as cold until it runs again).
 *
 * @since 0.1.0
 * @experimental
 */
export const layerMemory: Layer.Layer<StreamStateStore> = Layer.effect(StreamStateStore, makeMemoryStreamStateStore)

/**
 * A {@link StreamStateStore} kept in `kv`, for
 * the `Replicator`: `@causalog/kv`'s `streamStateBacking(backing)` adapts a
 * key-value store's backing to it, so the state lives beside the events it
 * describes.
 *
 * **Example** (Keeping the state across restarts)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { StreamState } from "@causalog/sync/device"
 * import type { StreamStateKV } from "causalog/sync-ports"
 *
 * // The device's key-value backing, e.g. `streamStateBacking(backing)` of `@causalog/kv`.
 * declare const kv: StreamStateKV
 *
 * export const selections = Effect.gen(function* () {
 *   return yield* (yield* StreamState.StreamStateStore).all // every selection record kept
 * }).pipe(Effect.provide(StreamState.layerKv(kv)))
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const layerKv = (kv: StreamStateKV): Layer.Layer<StreamStateStore> =>
	Layer.effect(StreamStateStore, makeKVStreamStateStore(kv))
