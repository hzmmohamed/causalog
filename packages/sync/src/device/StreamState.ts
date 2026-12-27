/**
 * StreamState — what a store remembers about a replication selection.
 *
 * Two kinds of record, deliberately **not** a history table:
 *
 * - **a watermark per seed** (`convergedAt`, `remoteCount`) — this is
 *   load-bearing, not a cache. {@link Replicator.probe} compares the remote's
 *   current cardinality to the cardinality recorded here at last convergence;
 *   without it there is nothing sound to compare against, because local counts
 *   drift independently as the device authors its own events. It also buys a
 *   freshness TTL, so a cold start does not fire a probe per selection before
 *   anything renders, and an honest offline "reference data as of 14:32".
 *
 * - **a record per selection** — `lastProbeAt`, and a capped ring of runs that
 *   actually transferred. Pure observability, and it earns its place because
 *   there are no remote logs on a phone in the field. Runs that moved nothing
 *   are not recorded; `lastProbeAt` already says "we looked and there was
 *   nothing."
 *
 * ## Why the watermark is per seed
 *
 * A selection is a union of seeds, and what a watermark certifies — "this seed's
 * remote set, and its closure, were local as of T" — is a fact about one seed.
 * It used to be filed under the selection's key, which is a hash of the selection's
 * whole definition, so every change to that definition discarded what the
 * device knew about the seeds that had not changed. Adding one seed to
 * `myWork` left a device holding every assignment it had ever pulled reporting
 * that the selection had never converged — and failing, offline, where it should
 * have served stale. Parameterized selections lost it the same way every time
 * their parameters moved.
 *
 * Keyed by seed, a definition change leaves exactly the new seeds unconfirmed,
 * which is what a consumer can then reason about: see {@link isCold} and
 * {@link unconfirmedSeeds}.
 *
 * Probe *history* is deliberately absent. "Nothing new" is the overwhelmingly
 * common outcome and there would be thousands of them.
 *
 * ## The namespacing rule
 *
 * Stream state is **local, per-store, ephemeral** — the same category as
 * `is_synced`, and it must never enter an event's hash. More sharply: a
 * persisted watermark MUST be namespaced by the same identity as the event
 * store it describes. A watermark that outlives its database asserts
 * convergence over events that are no longer there.
 *
 * ## Giving it to the replicator
 *
 * The `Replicator` requires a {@link StreamStateStore}: {@link layerMemory} for
 * a device that keeps no state across restarts (tests, training mode), or
 * {@link layerKv} over the device's key-value backing, so a restart while
 * offline can still serve what converged before.
 *
 * @module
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

/** How many transferring runs to keep per selection. */
export const RUN_HISTORY_LIMIT = 20

/**
 * One run that moved events. Its `duration` is a `Duration`, stored as
 * `durationMs`, in milliseconds, the form every device has stored.
 */
export const RunRecordSchema = S.Struct({
	at: S.DateTimeUtcFromString,
	seedsSeen: S.Number,
	ancestorsSeen: S.Number,
	fetched: S.Number,
	duration: S.DurationFromMillis,
}).pipe(S.encodeKeys({ duration: "durationMs" }))

export type RunRecord = typeof RunRecordSchema.Type

/** What is known about one seed: when it last agreed with the remote, and at what size. */
export const SeedWatermarkSchema = S.Struct({
	convergedAt: S.DateTimeUtcFromString,
	/** The remote's cardinality for this seed at `convergedAt` — what the probe compares against. */
	remoteCount: S.Number,
})

export type SeedWatermark = typeof SeedWatermarkSchema.Type

/** The per-selection record: observability only. The watermark lives per seed. */
export const StreamStateSchema = S.Struct({
	key: S.String,
	lastProbeAt: S.optional(S.DateTimeUtcFromString),
	/** Newest first, capped at {@link RUN_HISTORY_LIMIT}. */
	runs: S.Array(RunRecordSchema),
})

export type StreamState = typeof StreamStateSchema.Type

export const emptyStreamState = (key: StreamKey): StreamState => ({
	key,
	runs: [],
})

/**
 * One selection as the store currently sees it: its own record, plus the
 * watermarks of whichever of its seeds have converged at least once.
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
 */
export const isCold = (state: SelectionState): boolean => HashMap.isEmpty(state.converged)

/** The seeds that have never converged — what a `stale` selection may be missing. */
export const unconfirmedSeeds = (state: SelectionState): ReadonlyArray<string> =>
	Arr.filter(state.seedKeys, (key) => !HashMap.has(state.converged, key))

/**
 * The oldest convergence among the seeds that have one.
 *
 * The honest "as of" for a selection served stale: nothing it holds is known to be
 * newer than this.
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
 */
export const convergedAt = (state: SelectionState): Option.Option<DateTime.Utc> =>
	Arr.isReadonlyArrayEmpty(unconfirmedSeeds(state)) ? oldestSeedConvergedAt(state) : Option.none()

/**
 * Is a selection's last convergence younger than `ttl` (a number is
 * milliseconds), recent enough to skip the liveness probe?
 *
 * Correctness never depends on this — a stale answer costs one probe, and an
 * unconfirmed seed reports "not fresh", which is the right fallback.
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
 * Not a placeholder: this is what tests and training mode use permanently, and
 * what a durable implementation is checked against.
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
 * A {@link StreamStateStore} in memory, for the `Replicator`: what tests and
 * training mode use, and a device that keeps no replication state across
 * restarts (each restart then probes every selection once, and a selection
 * that converged before reads as cold until it runs again).
 */
export const layerMemory: Layer.Layer<StreamStateStore> = Layer.effect(StreamStateStore, makeMemoryStreamStateStore)

/**
 * A {@link StreamStateStore} kept in `kv`, for
 * the `Replicator`: `@causalog/kv`'s `streamStateBacking(backing)` adapts a
 * key-value store's backing to it, so the state lives beside the events it
 * describes.
 */
export const layerKv = (kv: StreamStateKV): Layer.Layer<StreamStateStore> =>
	Layer.effect(StreamStateStore, makeKVStreamStateStore(kv))
