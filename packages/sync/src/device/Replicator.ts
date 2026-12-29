/**
 * Replicator runs a selection's descriptor against the hub: `run` converges it,
 * its seeds and every ancestor they backlink, into the device's store page by
 * page, and `probe` asks whether the remote changed since the counts the
 * {@link StreamStateStore} recorded at the last convergence.
 *
 * ```ts
 * import { Duration, Effect, Layer, Schema as S } from "effect"
 * import { Model, Registry } from "causalog"
 * import { ReplicationStream, Replicator, StreamState } from "@causalog/sync/device"
 *
 * const registry = Registry.define({
 *   Shipping: {
 *     PackageScanned: { payload: { hub: S.String }, oneFactPer: "occurrence", authoring: "device" },
 *   },
 * })
 * const { Filter } = Model.kit(registry)
 * const scansAt = ReplicationStream.make("scansAt", (p: { readonly hub: string }) =>
 *   Filter.tag("PackageScanned").where({ hub: p.hub })
 * )
 *
 * // Pull the scans at Cairo: how many events moved, and how long it took.
 * export const pull = Effect.gen(function* () {
 *   const stats = yield* (yield* Replicator.Replicator).run(scansAt({ hub: "cairo" }))
 *   return `${stats.fetched} fetched in ${Duration.format(stats.duration)}`
 * })
 *
 * // The replicator over the hub and the device's store in context, its state in memory.
 * export const replicator = Replicator.layer.pipe(Layer.provide(StreamState.layerMemory))
 * ```
 *
 * Converged means that every backlink of every event of the selection the
 * device holds resolves locally. A hub that does not answer fails a run with
 * {@link ReplicationUnavailable}, refused credentials with
 * {@link ReplicationDenied}, and events that break their own ids with
 * {@link ReplicatedEventRejected}; an interrupted or failed run records no
 * watermark.
 *
 * @module
 *
 * @since 0.1.0
 * @experimental
 */
import {
	Context,
	DateTime,
	Duration,
	Effect,
	Layer,
	Option,
	Schema as S,
	Stream,
} from "effect"

import { deriveSeedKey, isUnfiltered } from "./ReplicationStream.js"
import { Hub, SyncInbox } from "causalog/sync-ports"
import { StreamStateStore } from "./StreamState.js"

import type { ReplicationStreamDescriptor, StreamKey } from "./ReplicationStream.js"
import type { HubCallError, HubService, StreamSeed } from "causalog/sync-ports"
import type { EventNotFound, StorageFailure } from "causalog"

// ============================================================================
// Errors
// ============================================================================

/**
 * The remote could not be reached, or refused the request.
 *
 * Kept distinct from the two below so consumers can branch on it — this is the
 * one a UI renders as "offline", and the only one a retry is likely to fix.
 *
 * @since 0.1.0
 * @experimental
 */
export class ReplicationUnavailable extends S.TaggedError<ReplicationUnavailable>()(
	"ReplicationUnavailable",
	{
		streamKey: S.String,
		phase: S.Literals(["resolve", "probe", "fetch"]),
		message: S.String,
	}
) {}

/**
 * The store refused an event the remote served for the stream `streamKey`:
 * `reason` is the store's tag (its content does not hash to `eventId`, it has
 * no canonical form, a parent is not local, a backlink names the wrong tag,
 * or a required backlink is missing).
 *
 * This is the network trust boundary failing, not a transient fault: the remote
 * is serving something other than what it claims. Never retried: stop the stream.
 *
 * @since 0.1.0
 * @experimental
 */
export class ReplicatedEventRejected extends S.TaggedError<ReplicatedEventRejected>()(
	"ReplicatedEventRejected",
	{
		streamKey: S.String,
		eventId: S.String,
		reason: S.Literals([
			"ContentAddressMismatched",
			"PayloadNotCanonical",
			"CausalParentMissing",
			"BacklinkTagInvalid",
			"BacklinkMissing",
		]),
	}
) {
	get message() {
		return `The remote served ${this.eventId} for ${this.streamKey}, and the store refused it: ${this.reason}`
	}
}

/**
 * The remote refused us — no valid token.
 *
 * Deliberately NOT a flavour of {@link ReplicationUnavailable}, because the two
 * demand opposite responses. Unreachable is a state you wait out, and a selection
 * that converged before can keep serving its local closure meanwhile. Denied is
 * a state you *act* on: waiting never fixes it, and a device that degrades to
 * "working offline" here will sit there indefinitely while its session is dead.
 * So this must never take the degraded path.
 *
 * @since 0.1.0
 * @experimental
 */
export class ReplicationDenied extends S.TaggedError<ReplicationDenied>()("ReplicationDenied", {
	streamKey: S.String,
	phase: S.Literals(["resolve", "probe", "fetch"]),
}) {}

/**
 * The selection cannot be executed on this substrate.
 *
 * Today's only case: a *pull* of an unfiltered selection. "Everything your gate will
 * give me" needs a wildcard the RPC surface does not offer — `FetchByFilter`
 * requires at least one filter. Unfiltered descriptors are still legal; they are
 * how the residual *push* stream is expressed.
 *
 * @since 0.1.0
 * @experimental
 */
export class ReplicationUnsupported extends S.TaggedError<ReplicationUnsupported>()(
	"ReplicationUnsupported",
	{
		streamKey: S.String,
		message: S.String,
	}
) {}

/**
 * What a {@link ReplicatorService} run or probe can fail with.
 *
 * @since 0.1.0
 * @experimental
 */
export type ReplicationError =
	| ReplicationUnavailable
	| ReplicationDenied
	| ReplicatedEventRejected
	| StorageFailure
	| ReplicationUnsupported

// ============================================================================
// Results
// ============================================================================

/**
 * Per-seed remote cardinality, keyed by the seed's content address.
 *
 * @since 0.1.0
 * @experimental
 */
export type RemoteCounts = Readonly<Record<string, number>>

/**
 * What one {@link ReplicatorService.run} moved, and the counts it converged on.
 *
 * @since 0.1.0
 * @experimental
 */
export interface RunStats {
	readonly streamKey: StreamKey
	readonly seedsSeen: number
	readonly ancestorsSeen: number
	/** Events actually transferred — the rest were already local. */
	readonly fetched: number
	readonly alreadyLocal: number
	/** How long the run took, on the Effect clock. */
	readonly duration: Duration.Duration
	/** Feeds the watermark, which is what makes {@link probe} sound. */
	readonly remoteCounts: RemoteCounts
	readonly convergedAt: DateTime.Utc
}

// ============================================================================
// Internals
// ============================================================================

/** `FetchByFilter`'s limit is clamped to 1..100 server-side. */
const PAGE_SIZE = 100

/**
 * Classify a transport failure.
 *
 * `SyncAuthDenied` is the ONE case that must not read as "offline" — see
 * {@link ReplicationDenied}. Everything else is genuinely indistinguishable
 * from an unreachable server from here, and is treated as such.
 */
const transportFailure =
	(streamKey: StreamKey, phase: "resolve" | "probe" | "fetch") =>
	(cause: unknown): ReplicationUnavailable | ReplicationDenied =>
		typeof cause === "object" &&
		cause !== null &&
		"_tag" in cause &&
		cause._tag === "SyncAuthDenied"
			? new ReplicationDenied({ streamKey, phase })
			: new ReplicationUnavailable({
					streamKey,
					phase,
					message: String(cause),
				})

// ============================================================================
// Replicator
// ============================================================================

/**
 * The replicator: probes a selection's remote for change, and runs it to convergence.
 *
 * @since 0.1.0
 * @experimental
 */
export interface ReplicatorService {
	/**
	 * Has the remote **changed** since the counts recorded at last
	 * convergence? `true` when any seed's remote count differs from its
	 * recorded one, in either direction: a count that grew means new events,
	 * and one that shrank (a hub restored from a backup, a seed whose
	 * visibility narrowed) means the recorded watermark no longer describes
	 * the remote. Either way the selection needs a run.
	 *
	 * Compares remote to **remote**, never remote to local. The device authors
	 * its own events matching the same seeds, so local and remote cardinalities
	 * drift in both directions and their equality means nothing. Append-only
	 * monotonicity makes "the remote total is unchanged ⟹ nothing new" hold
	 * exactly, which is what buys a ~300-byte liveness check.
	 *
	 * No recorded counts (cold start) ⟹ changed ⟹ run, without asking the
	 * remote. Correct fallback, no special case.
	 *
	 * A probe that asked the remote is recorded in the {@link StreamStateStore}: unchanged confirms each converged seed's watermark as of now
	 * (`recordConfirmed`), changed records only that we looked (`recordProbe`).
	 */
	readonly probe: (
		descriptor: ReplicationStreamDescriptor,
		since: RemoteCounts | undefined
	) => Effect.Effect<boolean, ReplicationError>

	/**
	 * Converge the selection: seeds plus their full ancestor closure.
	 *
	 * Page by page: each page's closure and events are inserted before the next
	 * page is fetched, and the seed's cursor is recorded in the
	 * {@link StreamStateStore} after each one. A run resumes every seed from
	 * its cursor, so an interrupted run keeps what it moved and a converged
	 * seed re-reads only its last page plus what is new.
	 *
	 * On completion, the run is recorded (`recordRun`):
	 * each seed's watermark (its remote count, converged now) and, when it
	 * moved anything, a run record. An interrupted or failed run records no
	 * watermark.
	 *
	 * `fromStart` ignores the cursors and pages every seed from the beginning:
	 * the escape hatch for a remote whose visibility widened behind a cursor
	 * (sync design §8 Stage 2; Stage 3's visibility epoch replaces it).
	 */
	readonly run: (
		descriptor: ReplicationStreamDescriptor,
		options?: { readonly fromStart?: boolean }
	) => Effect.Effect<RunStats, ReplicationError>
}

/**
 * The replicator, as {@link layer} provides it.
 *
 * @since 0.1.0
 * @experimental
 */
export class Replicator extends Context.Service<Replicator, ReplicatorService>()(
	"causalog/Replicator"
) {}

/**
 * Builds the replicator over the device's inbox, its hub and its stream state.
 *
 * @since 0.1.0
 * @experimental
 */
export const make = Effect.gen(function* () {
	const inbox = yield* SyncInbox
	const source = yield* Hub

	/**
	 * `replicateFromRemote` already does local-membership-then-fetch-then-verify
	 * in one call, so we hand it the hub with its fetch classified. Membership
	 * is fused with the fetch: no id is looked up twice, and a dry run costs no
	 * local queries at all.
	 */
	/**
	 * A failed fetch is classified exactly like a failed lookup — unreachable or
	 * denied, phase "fetch" — instead of being cast away.
	 *
	 * `replicateFromRemote` passes the hub's answer on as it came, so the
	 * classified errors come out of it untouched: a network drop between the
	 * lookup and the fetch is `ReplicationUnavailable` (phase "fetch"), never a
	 * local storage fault. The fetch fails with nothing else, so the type
	 * leaves the hub's not-found and call errors out (a storage failure of the
	 * hub is classified too; the store's own remain).
	 */
	const withClassifiedFetch = <A, E, R>(streamKey: StreamKey, effect: Effect.Effect<A, E, R | Hub>) =>
		effect.pipe(
			Effect.provideService(Hub, {
				...source,
				fetchEvent: (eventId: string) =>
					source.fetchEvent(eventId).pipe(Effect.mapError(transportFailure(streamKey, "fetch"))),
			} as unknown as HubService)
		) as Effect.Effect<A, Exclude<E, EventNotFound | HubCallError> | ReplicationUnavailable | ReplicationDenied, Exclude<R, Hub>>

	const replicateOne = (streamKey: StreamKey, eventId: string) =>
		withClassifiedFetch(streamKey, inbox.replicateFromRemote(eventId)).pipe(
			Effect.catchTags({
				// The remote's data is wrong, not this device's disk: integrity, not
				// storage. A parent not local means the closure step missed an
				// ancestor, a defect in this module; classifying it as storage
				// would have it read as a transient blip worth retrying forever.
				ContentAddressMismatched: (e) => Effect.fail(new ReplicatedEventRejected({ streamKey, eventId, reason: e._tag })),
				PayloadNotCanonical: (e) => Effect.fail(new ReplicatedEventRejected({ streamKey, eventId, reason: e._tag })),
				CausalParentMissing: (e) => Effect.fail(new ReplicatedEventRejected({ streamKey, eventId, reason: e._tag })),
				BacklinkTagInvalid: (e) => Effect.fail(new ReplicatedEventRejected({ streamKey, eventId, reason: e._tag })),
				BacklinkMissing: (e) => Effect.fail(new ReplicatedEventRejected({ streamKey, eventId, reason: e._tag })),
			})
		)

	/**
	 * Where each seed's pull resumes, and where a run, a probe and a confirmed
	 * watermark are recorded (`StreamState.layerMemory`, `StreamState.layerKv`).
	 */
	const state = yield* StreamStateStore

	interface SeedRun {
		readonly seedsSeen: number
		readonly ancestorsSeen: number
		readonly fetched: number
		readonly alreadyLocal: number
		readonly remoteCount: number
	}

	/**
	 * Drain one seed from its cursor, inserting as it goes.
	 *
	 * Each page is self-sufficient — `replicateFromRemote` walks an event's own
	 * ancestors before inserting it — so a page's rows can go in before the next
	 * page is asked for, and the cursor after them is a sound resume point: every
	 * match below it is local, closure included. `done` skips ids this run has
	 * already handled for another seed or page (shared ancestors), a pure saving
	 * since inserts are idempotent.
	 */
	const runSeed = (
		descriptor: ReplicationStreamDescriptor,
		seed: StreamSeed,
		fromStart: boolean,
		done: Set<string>
	): Effect.Effect<SeedRun, ReplicationError> =>
		Effect.gen(function* () {
			const seedKey = deriveSeedKey(seed)
			const resumeFrom = fromStart ? Option.none<string>() : yield* state.readCursor(seedKey)

			const replicateNew = (ids: ReadonlyArray<string>) =>
				Effect.forEach(
					ids.filter((id) => !done.has(id)),
					(id) => {
						done.add(id)
						return replicateOne(descriptor.key, id)
					},
					{ concurrency: 5 }
				)

			const pages = yield* Stream.paginate(resumeFrom, (cursor: Option.Option<string>) =>
				source.fetchByFilter([seed], PAGE_SIZE, Option.getOrUndefined(cursor)).pipe(
					Effect.mapError(transportFailure(descriptor.key, "resolve")),
					Effect.flatMap((page) =>
						Effect.gen(function* () {
							const pageIds = new Set(page.events.map((e) => e.id as string))
							const ancestors = yield* replicateNew(
								page.ancestorIds.map((id) => id as string).filter((id) => !pageIds.has(id))
							)
							const events = yield* replicateNew([...pageIds])
							// Only a full page moves the cursor: the last page's end is
							// where the next run picks up what is new.
							if (page.nextCursor !== undefined) {
								yield* state.writeCursor(seedKey, page.nextCursor)
							}
							const all = [...ancestors, ...events]
							const fetched = all.filter((r) => r._tag === "Fetched").length
							return [
								[
									{
										seedsSeen: page.events.length,
										ancestorsSeen: ancestors.length,
										fetched,
										alreadyLocal: all.length - fetched,
										totalCount: page.totalCount,
									},
								],
								page.nextCursor === undefined
									? Option.none<Option.Option<string>>()
									: Option.some(Option.some(page.nextCursor)),
							] as const
						})
					)
				)
			).pipe(Stream.runCollect)

			// The watermark needs the seed's whole remote count. A page fetched
			// from a cursor counts only what lies beyond it, so a resumed seed
			// asks once more without one — the probe's own one-row request.
			const remoteCount = Option.isNone(resumeFrom)
				? (pages[0]?.totalCount ?? 0)
				: yield* source.fetchByFilter([seed], 1).pipe(
						Effect.mapError(transportFailure(descriptor.key, "probe")),
						Effect.map((page) => page.totalCount)
					)

			const sum = (field: "seedsSeen" | "ancestorsSeen" | "fetched" | "alreadyLocal") =>
				pages.reduce((total, page) => total + page[field], 0)

			return {
				seedsSeen: sum("seedsSeen"),
				ancestorsSeen: sum("ancestorsSeen"),
				fetched: sum("fetched"),
				alreadyLocal: sum("alreadyLocal"),
				remoteCount,
			} satisfies SeedRun
		})

	const run = (
		descriptor: ReplicationStreamDescriptor,
		options?: { readonly fromStart?: boolean }
	): Effect.Effect<RunStats, ReplicationError> =>
		Effect.gen(function* () {
			if (isUnfiltered(descriptor)) {
				return yield* Effect.fail(
					new ReplicationUnsupported({
						streamKey: descriptor.key,
						message:
							"unfiltered pull is not supported on the RPC substrate — FetchByFilter requires at least one filter",
					})
				)
			}

			const startedAt = yield* DateTime.now
			const done = new Set<string>()
			const seeds = yield* Effect.forEach(
				descriptor.seeds,
				(seed) => runSeed(descriptor, seed, options?.fromStart === true, done),
				{ concurrency: 3 }
			)

			const convergedAt = yield* DateTime.now
			const total = (field: "seedsSeen" | "ancestorsSeen" | "fetched" | "alreadyLocal") =>
				seeds.reduce((sum, seed) => sum + seed[field], 0)

			const stats: RunStats = {
				streamKey: descriptor.key,
				seedsSeen: total("seedsSeen"),
				ancestorsSeen: total("ancestorsSeen"),
				fetched: total("fetched"),
				alreadyLocal: total("alreadyLocal"),
				duration: DateTime.distance(startedAt, convergedAt),
				remoteCounts: Object.fromEntries(
					descriptor.seeds.map((seed, i) => [deriveSeedKey(seed), seeds[i]?.remoteCount ?? 0])
				),
				convergedAt,
			}

			// The watermark per seed and, when it moved something, a run record:
			// what `probe` compares against next time.
			yield* state.recordRun(stats)

			yield* Effect.logDebug(
				`[Replicator] ${descriptor.toString()} converged — ` +
					`${stats.fetched} fetched, ${stats.alreadyLocal} already local, ${Duration.format(stats.duration)}`
			)

			return stats
		}).pipe(
			Effect.withSpan("replicator.run", {
				attributes: {
					"stream.name": descriptor.name,
					"stream.key": descriptor.key,
				},
			}),
			// A run cut short — the atom runtime it lives under rebuilt, the app
			// backgrounded, the live tick's scope tore down — keeps every page it
			// inserted, and the next run resumes each seed from its cursor. The
			// watermark still advances only on a completed run, so an interrupted
			// selection keeps reporting itself unconverged until then.
			Effect.onInterrupt(() =>
				Effect.logWarning(
					`[Replicator] ${descriptor.toString()} run interrupted before converging — ` +
						"pages inserted so far are kept, and the next run resumes each seed from its cursor"
				)
			)
		)

	const probe = (
		descriptor: ReplicationStreamDescriptor,
		since: RemoteCounts | undefined
	): Effect.Effect<boolean, ReplicationError> =>
		since === undefined
			? Effect.succeed(true)
			: Effect.gen(function* () {
					const changed = yield* Effect.forEach(
						descriptor.seeds,
						(seed) =>
							source.fetchByFilter([seed], 1).pipe(
								Effect.mapError(transportFailure(descriptor.key, "probe")),
								Effect.map((page) => page.totalCount !== (since[deriveSeedKey(seed)] ?? -1))
							),
						{ concurrency: 3 }
					).pipe(Effect.map((seeds) => seeds.includes(true)))
					const at = yield* DateTime.now
					// Unchanged confirms the seeds' watermarks without a transfer;
					// changed is only "we looked", and the run that follows records.
					yield* changed ? state.recordProbe(descriptor.key, at) : state.recordConfirmed(descriptor, at)
					return changed
				})

	return { probe, run } satisfies ReplicatorService
})

/**
 * The {@link Replicator} over the `Hub`, the `SyncInbox` and the
 * {@link StreamStateStore} in context: the state store is where it resumes each
 * seed's pull and records its runs, probes and watermarks
 * (`StreamState.layerMemory`, `StreamState.layerKv(backing)`).
 *
 * @since 0.1.0
 * @experimental
 */
export const layer = Layer.effect(Replicator, make)
