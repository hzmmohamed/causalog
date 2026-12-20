/**
 * Import (BK01, `docs/architecture/operations.md` §1): segments `Export.run` wrote, replayed into a store
 * through its replicated insert, on any store.
 *
 * - {@link run}: the import, over any store's built context.
 * - {@link fromMemory} and {@link fromDirectory}: two sources, in memory and in a directory of files.
 *
 * Segments are read in the order of their position ranges, which must not overlap. Each is checked whole
 * before any of it is stored: its footer (format, range, count, the digest of its ids), each line's shape,
 * and each line's content against its id (the re-hash). It is then stored through the replicated insert
 * (`SyncInbox.insertReplicatedEvents`), which checks every event again (canonical form, re-hash, parents
 * held, backlink tags). A segment that fails fails the import with {@link SegmentRefused}, naming it;
 * segments before it stay stored. Events the store holds already are skipped, so an import repeated after
 * a failure goes on where it stopped.
 *
 * Imported events are held as received from a remote: none is pending on the importing store. Each keeps
 * its `persistedAt` and its payload revision (`rev`). The store's own positions and instance id are its
 * own: positions issued by the exporting store mean nothing here (`queries.md` §4).
 *
 * @module
 */
import { Context, Effect, FileSystem, Path, Result, Schema as S } from "effect"

import { hashEvent } from "./EventHash.js"
import { segmentDigest, segmentFormat, segmentRange } from "./Segments.js"
import { FetchEventResponseSchema, SyncInbox } from "./SyncPorts.js"

import type { PlatformError } from "effect/PlatformError"
import type { PersistedStorageError } from "./StoreErrors.js"
import type { FetchEventResponse } from "./SyncPorts.js"

/** Where an import reads segments from: their keys, and each one's text. */
export interface SegmentSource<E = never> {
	/** The keys of every segment, in any order. */
	readonly keys: Effect.Effect<ReadonlyArray<string>, E>
	/** The text of the segment `key`. */
	readonly read: (key: string) => Effect.Effect<string, E>
}

/** Options of {@link run}. */
export interface ImportOptions<E = never> {
	/** Where the segments come from. */
	readonly from: SegmentSource<E>
}

/** What {@link run} answers: how many segments it read, and how many events they held. */
export interface Imported {
	readonly segments: number
	readonly events: number
}

/**
 * A segment that cannot be imported: its key names no position range or overlaps another segment's, its
 * footer is missing or disagrees with its lines, a line is malformed or does not hash to its id, or the
 * store's replicated insert refused one of its events (`cause`). `line` is the 1-based line, when one is
 * to blame. Final: the segment is damaged, or not one `Export.run` wrote.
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
	count: S.Number,
	digest: S.String,
})

const decodeLine = S.decodeUnknownResult(FetchEventResponseSchema)
const decodeFooter = S.decodeUnknownResult(Footer)

/** The events of segment `key` once every check of its own passed, or why it is refused. */
const checkSegment = (
	key: string,
	[from, to]: readonly [number, number],
	text: string
): Result.Result<ReadonlyArray<FetchEventResponse>, SegmentRefused> => {
	const refused = (reason: string, line?: number) =>
		Result.fail(new SegmentRefused({ segment: key, reason, ...(line === undefined ? {} : { line }) }))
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
	const footer = decodeFooter(footerLine[1])
	if (Result.isFailure(footer)) return refused("its last line is not a segment footer", footerLine[0])
	if (footer.success.from !== from || footer.success.to !== to)
		return refused(`its footer names positions ${footer.success.from}-${footer.success.to}, its key ${from}-${to}`)
	if (footer.success.count !== numbered.length)
		return refused(`its footer counts ${footer.success.count} events, it holds ${numbered.length}`)
	if (numbered.length === 0 || numbered.length > to - from + 1)
		return refused(`${numbered.length} events cannot fill positions ${from}-${to}`)
	const events: Array<FetchEventResponse> = []
	for (const [line, value] of numbered) {
		const event = decodeLine(value)
		if (Result.isFailure(event)) return refused("not an event in stored form", line)
		const computed = hashEvent({
			tag: event.success.tag,
			payload: event.success.payload,
			occurredAt: event.success.occurredAt,
			backlinks: event.success.backlinks as Record<string, string>,
		})
		if (computed !== event.success.id) return refused(`its content hashes to ${computed}, not ${event.success.id}`, line)
		events.push(event.success)
	}
	const digest = segmentDigest(events.map((event) => event.id))
	if (digest !== footer.success.digest) return refused(`its ids digest to ${digest}, its footer says ${footer.success.digest}`)
	return Result.succeed(events)
}

/**
 * Replays the segments of `options.from` into `store` (a store layer's built context), in position order,
 * through its replicated insert. Fails with what the source fails with, with {@link SegmentRefused}, or
 * with the store's storage failure.
 */
export const run = <E>(
	store: Context.Context<SyncInbox>,
	options: ImportOptions<E>
): Effect.Effect<Imported, E | SegmentRefused | PersistedStorageError> =>
	Effect.gen(function* () {
		const inbox = Context.get(store, SyncInbox)
		const ranged: Array<{ readonly key: string; readonly range: readonly [number, number] }> = []
		for (const key of yield* options.from.keys) {
			const range = segmentRange(key)
			if (range === undefined)
				return yield* new SegmentRefused({ segment: key, reason: "its key names no position range (<from>-<to>.ndjson)" })
			ranged.push({ key, range })
		}
		ranged.sort((a, b) => a.range[0] - b.range[0])
		for (let i = 1; i < ranged.length; i++) {
			if (ranged[i]!.range[0] <= ranged[i - 1]!.range[1])
				return yield* new SegmentRefused({ segment: ranged[i]!.key, reason: `it overlaps segment ${ranged[i - 1]!.key}` })
		}
		let count = 0
		for (const { key, range } of ranged) {
			const events = yield* Effect.fromResult(checkSegment(key, range, yield* options.from.read(key)))
			for (let at = 0; at < events.length; at += insertBatch) {
				yield* inbox.insertReplicatedEvents(events.slice(at, at + insertBatch)).pipe(
					Effect.catchIf(
						(e): e is Exclude<typeof e, PersistedStorageError> => e._tag !== "PersistedStorageError",
						(cause) =>
							Effect.fail(
								new SegmentRefused({ segment: key, reason: `the store refused an event: ${cause._tag}`, cause })
							)
					)
				)
			}
			count += events.length
		}
		return { segments: ranged.length, events: count }
	})

/** A source over segments in memory, by key (what `Export.toMemory` collects). */
export const fromMemory = (segments: ReadonlyMap<string, string>): SegmentSource<never> => ({
	keys: Effect.sync(() => [...segments.keys()]),
	read: (key) => Effect.sync(() => segments.get(key) ?? ""),
})

/** A source over a directory `Export.toDirectory` wrote: its `<from>-<to>.ndjson` files. */
export const fromDirectory = (
	directory: string
): Effect.Effect<SegmentSource<PlatformError>, never, FileSystem.FileSystem | Path.Path> =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem
		const path = yield* Path.Path
		return {
			keys: Effect.map(fs.readDirectory(directory), (names) =>
				names.filter((name) => /^\d+-\d+\.ndjson$/.test(name))
			),
			read: (key) => fs.readFileString(path.join(directory, path.basename(key))),
		}
	})
