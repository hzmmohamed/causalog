/**
 * Import (BK01, `docs/architecture/operations.md` §1): segments `Export.run` wrote, replayed into a store
 * through its replicated insert, on any store.
 *
 * - {@link run}: the import, over any store's built context.
 * - {@link fromMemory} and {@link fromDirectory}: two sources, in memory and in a directory of files.
 *
 * The import reads the segments twice. First it checks the whole export, storing nothing: the segments in
 * the order of their ranges, which must not overlap; each segment's own checks (its footer's format, range
 * and count, each line's shape and canonical form, each line's content against its id, the digest of its
 * ids); and the chain of footers (each names where the previous segment ended, the first after 0, and only
 * the last says it is the last), so a lost segment, at the start, between or at the end, is named. Then it
 * stores each segment through the replicated insert (`SyncInbox.insertReplicatedEvents`, in batches of
 * 500), which checks every event again (canonical form, re-hash, parents held, backlink tags).
 *
 * A failure is {@link SegmentRefused}, naming the segment. When the first pass refuses, nothing is stored.
 * When the store's insert refuses an event (a parent it does not hold, say), the batches before it stay
 * stored, the earlier segments and the earlier batches of that segment; events the store holds already are
 * skipped, so an import repeated once the cause is fixed goes on where it stopped.
 *
 * Each event keeps its `persistedAt`, its payload revision (`rev`) and, when its line names one, its sync
 * state as authored here: `pending` (offered to the hub like one appended here), `uploaded` (synced, its hub
 * position unknown, so not yet known to be backed up: a device keeps it, and offers it again after a hub
 * restore), `refused` or `quarantined` (the verdict and its reason). An event whose line names none is held
 * as received from a remote. The store's own positions and instance id are
 * its own: positions issued by the exporting store mean nothing here (`queries.md` §4).
 *
 * @module
 * @since 0.1.0
 * @public
 */
import { Context, Effect, FileSystem, Path, Result, Schema as S } from "effect"

import { checkCanonical, hashEvent, PayloadNotCanonical } from "./EventHash.js"
import { isSegmentKey, segmentDigest, segmentFormat, segmentRange } from "./Segments.js"
import { isStorageFailure } from "./StorageFailure.js"
import { FetchEventResponseSchema, SyncInbox } from "./SyncPorts.js"

import type { PlatformError } from "effect/PlatformError"
import type { StorageFailure } from "./StoreErrors.js"
import type { AuthoredSyncState, FetchEventResponse } from "./SyncPorts.js"

/**
 * Where an import reads segments from: their keys, and each one's text.
 *
 * @since 0.1.0
 * @public
 */
export interface SegmentSource<E = never> {
	/** The keys of every segment, in any order. */
	readonly keys: Effect.Effect<ReadonlyArray<string>, E>
	/** The text of the segment `key`. */
	readonly read: (key: string) => Effect.Effect<string, E>
}

/**
 * Options of {@link run}.
 *
 * @since 0.1.0
 * @public
 */
export interface ImportOptions<E = never> {
	/** Where the segments come from. */
	readonly from: SegmentSource<E>
}

/**
 * What {@link run} answers: how many segments it read, how many events they held, and how many of those pending.
 *
 * @since 0.1.0
 * @public
 */
export interface Imported {
	readonly segments: number
	readonly events: number
	readonly pending: number
}

/**
 * Segments that cannot be imported. `segment` names the one to blame: its key names no position range or
 * overlaps another's, its footer is missing or disagrees with its lines, a line (`line`, 1-based) is
 * malformed, not in canonical form or does not hash to its id, the store's replicated insert refused one of
 * its events (`cause`), or a segment next to it is missing (the reason names the positions). With no
 * segment at all, `segment` is empty. Final: the export is damaged or incomplete, or not one `Export.run`
 * wrote.
 *
 * @since 0.1.0
 * @public
 */
export class SegmentRefused extends S.TaggedError<SegmentRefused>()("SegmentRefused", {
	segment: S.String,
	reason: S.String,
	line: S.optional(S.Number),
	cause: S.optional(S.Unknown),
}) {
	override get message(): string {
		return `segment ${this.segment}${this.line === undefined ? "" : `, line ${this.line}`}: ${this.reason}`
	}
}

/** Events one replicated insert stores at most: the hub's batch bound (`SyncInbox.insertReplicatedEvents`). */
const insertBatch = 500

const Footer = S.Struct({
	format: S.Literal(segmentFormat),
	from: S.Number,
	to: S.Number,
	after: S.Number,
	count: S.Number,
	digest: S.String,
	last: S.optional(S.Literal(true)),
})

const Line = S.Struct({
	...FetchEventResponseSchema.fields,
	pending: S.optional(S.Literal(true)),
	uploaded: S.optional(S.Literal(true)),
	flag: S.optional(S.String),
	refused: S.optional(S.String),
	quarantined: S.optional(S.String),
})

const decodeLine = S.decodeUnknownResult(Line)
const decodeFooter = S.decodeUnknownResult(Footer)

/** A segment that passed its own checks: its events, the sync states of those authored there, and its footer's chain. */
interface Checked {
	readonly events: ReadonlyArray<FetchEventResponse>
	readonly authored: ReadonlyMap<string, AuthoredSyncState>
	readonly pending: number
	readonly after: number
	readonly last: boolean
}

/** Segment `key`'s events once every check of its own passed, or why it is refused. */
const checkSegment = (key: string, [from, to]: readonly [number, number], text: string): Result.Result<Checked, SegmentRefused> => {
	const refused = (reason: string, line?: number, cause?: unknown) =>
		Result.fail(
			new SegmentRefused({
				segment: key,
				reason,
				...(line === undefined ? {} : { line }),
				...(cause === undefined ? {} : { cause }),
			})
		)
	const lines = text.split("\n")
	const numbered: Array<readonly [number, unknown]> = []
	for (let i = 0; i < lines.length; i++) {
		if (lines[i]!.trim().length === 0) continue
		try {
			numbered.push([i + 1, JSON.parse(lines[i]!) as unknown])
		} catch {
			return refused("not JSON", i + 1)
		}
	}
	const footerLine = numbered.pop()
	if (footerLine === undefined) return refused("empty: no footer")
	const decoded = decodeFooter(footerLine[1])
	if (Result.isFailure(decoded)) return refused("its last line is not a segment footer", footerLine[0])
	const footer = decoded.success
	if (footer.from !== from || footer.to !== to)
		return refused(`its footer names positions ${footer.from}-${footer.to}, its key ${from}-${to}`)
	if (footer.count !== numbered.length) return refused(`its footer counts ${footer.count} events, it holds ${numbered.length}`)
	const empty = from === 0
	if (empty ? numbered.length !== 0 : numbered.length === 0 || numbered.length > to - from + 1)
		return refused(`${numbered.length} events cannot fill positions ${from}-${to}`)
	if (!Number.isSafeInteger(footer.after) || footer.after < 0 || (!empty && footer.after >= from))
		return refused(`its footer says it follows position ${footer.after}, which is not before ${from}`)
	const events: Array<FetchEventResponse> = []
	const authored = new Map<string, AuthoredSyncState>()
	let pending = 0
	for (const [line, value] of numbered) {
		const decodedLine = decodeLine(value)
		if (Result.isFailure(decodedLine)) return refused("not an event in stored form", line)
		const { pending: isPending, uploaded, flag, refused: refusedFor, quarantined, ...event } = decodedLine.success
		const states = [isPending, uploaded, refusedFor, quarantined].filter((state) => state !== undefined)
		if (states.length > 1) return refused("it names more than one sync state", line)
		if (flag !== undefined && uploaded === undefined) return refused("it names a flag on an event not uploaded", line)
		let computed: string
		try {
			checkCanonical(event)
			computed = hashEvent({
				tag: event.tag,
				payload: event.payload,
				occurredAt: event.occurredAt,
				backlinks: event.backlinks as Record<string, string>,
			})
		} catch (e) {
			if (e instanceof PayloadNotCanonical) return refused(`not in canonical form: ${e.message}`, line, e)
			throw e
		}
		if (computed !== event.id) return refused(`its content hashes to ${computed}, not ${event.id}`, line)
		events.push(event)
		if (isPending === true) {
			authored.set(event.id, { state: "pending" })
			pending += 1
		} else if (uploaded === true) authored.set(event.id, flag === undefined ? { state: "uploaded" } : { state: "uploaded", flag })
		else if (refusedFor !== undefined) authored.set(event.id, { state: "refused", reason: refusedFor })
		else if (quarantined !== undefined) authored.set(event.id, { state: "quarantined", reason: quarantined })
	}
	const digest = segmentDigest(events.map((event) => event.id))
	if (digest !== footer.digest) return refused(`its ids digest to ${digest}, its footer says ${footer.digest}`)
	return Result.succeed({ events, authored, pending, after: footer.after, last: footer.last === true })
}

/** The positions between two segments, as a reason names them. */
const missing = (after: number, before: number) =>
	after + 1 === before - 1 ? `position ${after + 1}` : `positions ${after + 1}-${before - 1}`

/**
 * Replays the segments of `options.from` into `store` (a store layer's built context), in position order,
 * through its replicated insert, once the whole export passed its checks. Fails with what the source fails
 * with, with {@link SegmentRefused}, or with the store's storage failure.
 *
 * **Example** (Restoring an export into another store)
 *
 * ```ts
 * import { Effect, Layer } from "effect"
 * import { Actor, Commands } from "causalog"
 * import { Memory } from "causalog/memory"
 * import { Export, Import } from "causalog/store"
 * import { BookAdded, library } from "./library.js"
 *
 * export const restored = Effect.gen(function* () {
 *   const source = yield* Layer.build(Memory.layer(library))
 *   yield* Commands.run(BookAdded, { title: "Seeing Like a State", isbn: "978-0300078152" }).pipe(Effect.provide(source))
 *   const backup = Export.toMemory()
 *   yield* Export.run(source, { to: backup.to })
 *   const target = yield* Layer.build(Memory.layer(library))
 *   return yield* Import.run(target, { from: Import.fromMemory(backup.segments) }) // { segments: 1, events: 1, pending: 1 }
 * }).pipe(Actor.asSystem("restore"), Effect.scoped)
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const run = <E>(
	store: Context.Context<SyncInbox>,
	options: ImportOptions<E>
): Effect.Effect<Imported, E | SegmentRefused | StorageFailure> =>
	Effect.gen(function* () {
		const inbox = Context.get(store, SyncInbox)
		const ranged: Array<{ readonly key: string; readonly range: readonly [number, number] }> = []
		for (const key of yield* options.from.keys) {
			const range = segmentRange(key)
			if (range === undefined)
				return yield* new SegmentRefused({ segment: key, reason: "its key names no position range (<from>-<to>.ndjson)" })
			ranged.push({ key, range })
		}
		if (ranged.length === 0)
			return yield* new SegmentRefused({ segment: "", reason: "the source holds no segment: an export writes at least one" })
		ranged.sort((a, b) => a.range[0] - b.range[0])
		for (let i = 1; i < ranged.length; i++) {
			if (ranged[i]!.range[0] <= ranged[i - 1]!.range[1])
				return yield* new SegmentRefused({ segment: ranged[i]!.key, reason: `it overlaps segment ${ranged[i - 1]!.key}` })
		}
		const read = (key: string, range: readonly [number, number]) =>
			Effect.flatMap(options.from.read(key), (text) => Effect.fromResult(checkSegment(key, range, text)))

		// First pass: the whole export, storing nothing.
		let previous = 0
		for (let i = 0; i < ranged.length; i++) {
			const { key, range } = ranged[i]!
			const segment = yield* read(key, range)
			if (segment.after !== previous)
				return yield* new SegmentRefused({
					segment: key,
					reason:
						segment.after > previous
							? `a segment is missing before it: ${missing(previous, segment.after + 1)} (it follows position ${segment.after})`
							: `it follows position ${segment.after}, but the segment before it ends at ${previous}`,
				})
			if (segment.last && i < ranged.length - 1)
				return yield* new SegmentRefused({
					segment: key,
					reason: `it says it is the export's last segment, but ${ranged[i + 1]!.key} follows it`,
				})
			if (!segment.last && i === ranged.length - 1)
				return yield* new SegmentRefused({
					segment: key,
					reason: `the export's last segment is missing: the segments after position ${range[1]} are not in the source`,
				})
			previous = range[1]
		}

		// Second pass: each segment stored, checked again as it is read.
		let events = 0
		let pending = 0
		for (const { key, range } of ranged) {
			const segment = yield* read(key, range)
			for (let at = 0; at < segment.events.length; at += insertBatch) {
				yield* inbox.insertReplicatedEvents(segment.events.slice(at, at + insertBatch), { authored: segment.authored }).pipe(
					Effect.catchIf(
						(e): e is Exclude<typeof e, StorageFailure> => !isStorageFailure(e),
						(cause) =>
							Effect.fail(
								new SegmentRefused({
									segment: key,
									reason: `the store refused an event (${cause._tag}); the batches before it are stored`,
									cause,
								})
							)
					)
				)
			}
			events += segment.events.length
			pending += segment.pending
		}
		return { segments: ranged.length, events, pending }
	})

/**
 * A source over segments in memory, by key (what `Export.toMemory` collects).
 *
 * **Example** (Segments held in memory)
 *
 * ```ts
 * import { Effect, Layer } from "effect"
 * import { Memory } from "causalog/memory"
 * import { Import } from "causalog/store"
 * import { library } from "./library.js"
 *
 * // Not one `Export.run` wrote: the import names it and stores nothing.
 * const segments = new Map([["1-1.ndjson", "not a segment\n"]])
 *
 * export const refused = Effect.gen(function* () {
 *   const store = yield* Layer.build(Memory.layer(library))
 *   return yield* Import.run(store, { from: Import.fromMemory(segments) })
 * }).pipe(Effect.catchTag("SegmentRefused", (refused) => Effect.succeed(refused.segment)), Effect.scoped) // "1-1.ndjson"
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const fromMemory = (segments: ReadonlyMap<string, string>): SegmentSource<never> => ({
	keys: Effect.sync(() => [...segments.keys()]),
	read: (key) => Effect.sync(() => segments.get(key) ?? ""),
})

/**
 * A source over a directory `Export.toDirectory` wrote: its `<from>-<to>.ndjson` files.
 *
 * **Example** (Restoring from a directory an export wrote)
 *
 * ```ts
 * import { Effect, Layer } from "effect"
 * import { Memory } from "causalog/memory"
 * import { Import } from "causalog/store"
 * import { library } from "./library.js"
 *
 * export const restored = Effect.gen(function* () {
 *   const from = yield* Import.fromDirectory("backups/library")
 *   return yield* Import.run(yield* Layer.build(Memory.layer(library)), { from })
 * }).pipe(Effect.scoped) // FileSystem and Path: `NodeServices.layer`, from `@effect/platform-node`, provides them
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const fromDirectory = (
	directory: string
): Effect.Effect<SegmentSource<PlatformError>, never, FileSystem.FileSystem | Path.Path> =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem
		const path = yield* Path.Path
		return {
			keys: Effect.map(fs.readDirectory(directory), (names) => names.filter(isSegmentKey)),
			read: (key) => fs.readFileString(path.join(directory, path.basename(key))),
		}
	})
