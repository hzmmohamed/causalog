/**
 * Replicator — executes a {@link ReplicationStreamDescriptor} against a remote.
 *
 * The descriptor describes a scope; this interprets it. The split is the point:
 * a descriptor never learns *how* replication happens, so swapping the RPC
 * substrate for a connection-based protocol later replaces only the
 * {@link Hub} implementation and leaves every scope definition untouched.
 *
 * ## What "converged" guarantees
 *
 * > Every backlink of every locally-present event in the scope resolves locally.
 *
 * That is stronger than what the imperative call sites it replaces provided.
 * `replicateFromRemote` fetches exactly one event and does not walk ancestors,
 * so hand-written replication sequences guaranteed closure only insofar as
 * whoever wrote them enumerated every ancestor by hand — which, in practice,
 * they did not.
 *
 * Closure is affordable here because `FetchByFilter` already returns each
 * event's `flatIds` — **the transitive ancestor set is already on the wire**.
 * Filling it costs one extra batched round trip on a cold scope and nothing
 * afterwards, since membership is a single indexed lookup per id.
 *
 * @module
 */
import {
	Context,
	DateTime,
	Effect,
	Layer,
	Option,
	Schema as S,
	Stream,
} from "effect"

import { deriveSeedKey, isUnfiltered } from "./ReplicationStream.js"
import { Hub, SyncInbox } from "causalog/internal"
import { StreamStateStore } from "./StreamState.js"

import type { ReplicationStreamDescriptor, StreamKey } from "./ReplicationStream.js"
import type { HubService, StreamSeed } from "causalog/internal"

// ============================================================================
// Errors
// ============================================================================

/**
 * The remote could not be reached, or refused the request.
 *
 * Kept distinct from the two below so consumers can branch on it — this is the
 * one a UI renders as "offline", and the only one a retry is likely to fix.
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
 * A fetched event's content did not re-hash to the id we asked for.
 *
 * This is the network trust boundary failing, not a transient fault: the remote
 * is serving something other than what it claims. Never retried.
 */
export class ReplicationIntegrityError extends S.TaggedError<ReplicationIntegrityError>()(
	"ReplicationIntegrityError",
	{
		streamKey: S.String,
		eventId: S.String,
		message: S.String,
	}
) {}

/**
 * The remote refused us — no valid token.
 *
 * Deliberately NOT a flavour of {@link ReplicationUnavailable}, because the two
 * demand opposite responses. Unreachable is a state you wait out, and a scope
 * that converged before can keep serving its local closure meanwhile. Denied is
 * a state you *act* on: waiting never fixes it, and a device that degrades to
 * "working offline" here will sit there indefinitely while its session is dead.
 * So this must never take the degraded path.
 */
export class ReplicationDenied extends S.TaggedError<ReplicationDenied>()("ReplicationDenied", {
	streamKey: S.String,
	phase: S.Literals(["resolve", "probe", "fetch"]),
}) {}

/** The local store rejected a write. */
export class ReplicationStorageError extends S.TaggedError<ReplicationStorageError>()(
	"ReplicationStorageError",
	{
		streamKey: S.String,
		message: S.String,
	}
) {}

/**
 * The scope cannot be executed on this substrate.
 *
 * Today's only case: a *pull* of an unfiltered scope. "Everything your gate will
 * give me" needs a wildcard the RPC surface does not offer — `FetchByFilter`
 * requires at least one filter. Unfiltered descriptors are still legal; they are
 * how the residual *push* stream is expressed.
 */
export class ReplicationUnsupported extends S.TaggedError<ReplicationUnsupported>()(
	"ReplicationUnsupported",
	{
		streamKey: S.String,
		message: S.String,
	}
) {}

export type ReplicationError =
	| ReplicationUnavailable
	| ReplicationDenied
	| ReplicationIntegrityError
	| ReplicationStorageError
	| ReplicationUnsupported

// ============================================================================
// Results
// ============================================================================

/** Per-seed remote cardinality, keyed by the seed's content address. */
export type RemoteCounts = Readonly<Record<string, number>>

export interface RunStats {
	readonly streamKey: StreamKey
	readonly seedsSeen: number
	readonly ancestorsSeen: number
	/** Events actually transferred — the rest were already local. */
	readonly fetched: number
	readonly alreadyLocal: number
	readonly durationMs: number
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

export interface ReplicatorService {
	/**
	 * Has the remote **changed** since the counts recorded at last
	 * convergence? `true` when any seed's remote count differs from its
	 * recorded one, in either direction: a count that grew means new events,
	 * and one that shrank (a hub restored from a backup, a seed whose
	 * visibility narrowed) means the recorded watermark no longer describes
	 * the remote. Either way the scope needs a run.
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
	 * With a {@link StreamStateStore} in context, a probe that asked the remote
	 * is recorded: unchanged confirms each converged seed's watermark as of now
	 * (`recordConfirmed`), changed records only that we looked (`recordProbe`).
	 */
	readonly probe: (
		descriptor: ReplicationStreamDescriptor,
		since: RemoteCounts | undefined
	) => Effect.Effect<boolean, ReplicationError>

	/**
	 * Converge the scope: seeds plus their full ancestor closure.
	 *
	 * Page by page: each page's closure and events are inserted before the next
	 * page is fetched, and — when a {@link StreamStateStore} is in context — the
	 * seed's cursor is recorded after each one. A run resumes every seed from
	 * its cursor, so an interrupted run keeps what it moved and a converged
	 * seed re-reads only its last page plus what is new.
	 *
	 * On completion, with a state store, the run is recorded (`recordRun`):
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

export class Replicator extends Context.Service<Replicator, ReplicatorService>()(
	"@causalog/Replicator"
) {}

export const makeReplicator = Effect.gen(function* () {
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
	 * This used to type the port's failure as `never`. A transport failure then
	 * surfaced as whatever `replicateFromRemote` made of it: its remote-error
	 * wrapper turns fetch failures into `PersistedStorageError`, so a network
	 * drop between the lookup and the fetch read as a local STORAGE fault — a
	 * defect, not "the server went away", and never retried.
	 *
	 * The classified errors carry tags `replicateFromRemote` does not catch, so
	 * they pass through it untouched; the widened type says so honestly.
	 */
	const withClassifiedFetch = <A, E, R>(streamKey: StreamKey, effect: Effect.Effect<A, E, R | Hub>) =>
		effect.pipe(
			Effect.provideService(Hub, {
				...source,
				fetchEvent: (eventId: string) =>
					source.fetchEvent(eventId).pipe(Effect.mapError(transportFailure(streamKey, "fetch"))),
			} as unknown as HubService)
		) as Effect.Effect<A, E | ReplicationUnavailable | ReplicationDenied, Exclude<R, Hub>>

	const replicateOne = (streamKey: StreamKey, eventId: string) =>
		withClassifiedFetch(streamKey, inbox.replicateFromRemote(eventId)).pipe(
			Effect.catchTags({
				ContentAddressMismatch: (e) =>
					Effect.fail(
						new ReplicationIntegrityError({
							streamKey,
							eventId,
							message: `content address mismatch: computed ${e.computed}`,
						})
					),
				// A remote served an event that breaks the canonical-form rules
				// (`docs/spec/event-id.md` §6): the remote's data, not this disk.
				PayloadNotCanonical: (e) =>
					Effect.fail(
						new ReplicationIntegrityError({
							streamKey,
							eventId,
							message: `payload not canonical: ${e.reason} at ${e.path}`,
						})
					),
				// Integrity, not storage. The store refuses to insert an event whose
				// parents are absent, so reaching this means the closure step missed
				// an ancestor — a defect in this module, not a failing disk, and
				// classifying it as storage would have it read as a transient blip
				// worth retrying forever.
				MissingCausalParent: (e) =>
					Effect.fail(
						new ReplicationIntegrityError({
							streamKey,
							eventId,
							message: `closure incomplete: parent ${e.id} is not local`,
						})
					),
				// A remote served a real event whose backlink names the wrong tag
				// — the remote's data is wrong, not
				// this device's disk, so integrity rather than storage.
				InvalidBacklinkTag: (e) =>
					Effect.fail(
						new ReplicationIntegrityError({
							streamKey,
							eventId,
							message: `backlink "${e.backlinkKey}" on ${e.eventTag} names ${e.targetId}, tagged ${e.actualTag}, not one of [${e.expectedTags.join(", ")}]`,
						})
					),
				// A remote served an event whose recorded `rev` requires a
				// "from-now" backlink it lacks: the remote's data is wrong.
				BacklinkMissing: (e) =>
					Effect.fail(
						new ReplicationIntegrityError({
							streamKey,
							eventId,
							message: e.message,
						})
					),
				PersistedStorageError: (e) =>
					Effect.fail(
						new ReplicationStorageError({
							streamKey,
							message: e.message ?? String(e),
						})
					),
			})
		)

	/**
	 * Where each seed's pull resumes, and where a run, a probe and a confirmed
	 * watermark are recorded. Optional: without a state store (tests,
	 * in-process harnesses) every run pages from the beginning and leaves no
	 * record.
	 */
	const state = yield* Effect.serviceOption(StreamStateStore)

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
			const resumeFrom = fromStart
				? Option.none<string>()
				: Option.isSome(state)
					? yield* state.value.readCursor(seedKey)
					: Option.none<string>()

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
							if (page.nextCursor !== undefined && Option.isSome(state)) {
								yield* state.value.writeCursor(seedKey, page.nextCursor)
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
				durationMs: DateTime.toEpochMillis(convergedAt) - DateTime.toEpochMillis(startedAt),
				remoteCounts: Object.fromEntries(
					descriptor.seeds.map((seed, i) => [deriveSeedKey(seed), seeds[i]?.remoteCount ?? 0])
				),
				convergedAt,
			}

			// The watermark per seed and, when it moved something, a run record:
			// what `probe` compares against next time.
			if (Option.isSome(state)) yield* state.value.recordRun(stats)

			yield* Effect.logDebug(
				`[Replicator] ${descriptor.toString()} converged — ` +
					`${stats.fetched} fetched, ${stats.alreadyLocal} already local, ${stats.durationMs}ms`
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
			// inserted, and with a state store the next run resumes each seed from
			// its cursor. The watermark still advances only on a completed run, so
			// an interrupted scope keeps reporting itself unconverged until then.
			Effect.onInterrupt(() =>
				Effect.logWarning(
					`[Replicator] ${descriptor.toString()} run interrupted before converging — ` +
						(Option.isSome(state)
							? "pages inserted so far are kept, and the next run resumes each seed from its cursor"
							: "no state store in context, so the next run restarts this scope's pagination from the beginning")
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
					if (Option.isSome(state)) {
						const at = yield* DateTime.now
						// Unchanged confirms the seeds' watermarks without a transfer;
						// changed is only "we looked", and the run that follows records.
						yield* changed
							? state.value.recordProbe(descriptor.key, at)
							: state.value.recordConfirmed(descriptor, at)
					}
					return changed
				})

	return { probe, run } satisfies ReplicatorService
})

/**
 * The {@link Replicator} over the `Hub` and `SyncInbox` in context. A
 * {@link StreamStateStore} provided with them is where it records its runs,
 * probes and watermarks; without one it records nothing.
 */
export const ReplicatorLive = Layer.effect(Replicator, makeReplicator)
