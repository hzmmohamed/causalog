/**
 * Export (BK01, `docs/architecture/operations.md` §1): a store's log written out as NDJSON segments, in
 * position order, in the one format every store reads back with `Import.run`.
 *
 * - {@link run}: the export, over any store's built context.
 * - {@link toMemory} and {@link toDirectory}: two destinations, in memory and in a directory of files.
 *
 * Each segment holds at most `segmentSize` events (10,000 by default). Its key, `<from>-<to>.ndjson`,
 * names the store positions (sequence numbers) of its first and last events. Each line is one event in
 * stored form: `id`, `tag`, `payload` (as stored, the canonical form the id was hashed from), `occurredAt`,
 * `persistedAt`, `backlinks`, `rev` (the payload revision, outside the id) when recorded, and, for an event
 * authored on the store, its sync state: `pending: true` (still to send), `uploaded: true` (with the hub's
 * `flag` when it put one), or `refused` / `quarantined` with the hub's reason. The last line is the
 * footer: `{ "format": "causalog-segment/1", "from", "to", "after", "count", "digest", "last"? }`. `after`
 * is where the previous segment ended (0 for the first), `last: true` marks the export's last segment, and
 * the digest is SHA-256, hex, over the segment's event ids joined by `"\n"`. A store that holds no event
 * exports one segment, `0-0.ndjson`, with no line but its footer.
 *
 * The export reads up to the store's position when it starts, so events appended while it runs are left
 * for the next one. No read delivers events of tags the store's registry does not declare, so the export
 * refuses while the store holds any ({@link UnknownTagsHeld}).
 *
 * @module
 * @since 0.1.0
 * @public
 */
import { Context, Effect, FileSystem, Option, Path, Schema as S, Stream } from "effect"

import { EventStore } from "./EventStore.js"
import * as Filter from "./Filter.js"
import { decodePosition, sequenceOf } from "./Position.js"
import { defaultSegmentSize, footerOf, lineOf, segmentKey, segmentText } from "./Segments.js"
import { Sequenced } from "./StoreCapabilities.js"
import { SyncQueue } from "./SyncPorts.js"

import type { PlatformError } from "effect/PlatformError"
import type { EncodedEventNode } from "./EventStore.js"
import type { SegmentLine, SegmentPlace } from "./Segments.js"
import type { ReadFailure } from "./StoreErrors.js"
import type { AuthoredSyncState } from "./SyncPorts.js"

export { defaultSegmentSize }

/**
 * Where an export writes its segments: each segment's text under its key.
 *
 * @since 0.1.0
 * @public
 */
export interface SegmentSink<E = never> {
	/** Stores `text` under `key`, replacing what was there. */
	readonly write: (key: string, text: string) => Effect.Effect<void, E>
}

/**
 * Options of {@link run}.
 *
 * @since 0.1.0
 * @public
 */
export interface ExportOptions<E = never> {
	/** Where the segments go. */
	readonly to: SegmentSink<E>
	/** Events a segment holds at most; 10,000 when absent. */
	readonly segmentSize?: number | undefined
}

/**
 * One segment an export wrote.
 *
 * @since 0.1.0
 * @public
 */
export interface SegmentWritten {
	readonly key: string
	/** The positions of its first and last events (0 and 0 for an empty store's one segment). */
	readonly from: number
	readonly to: number
	readonly count: number
	/** SHA-256, hex, over its event ids joined by `"\n"`. */
	readonly digest: string
}

/**
 * What {@link run} answers: how many events it wrote, how many of them pending, and its segments in order.
 *
 * @since 0.1.0
 * @public
 */
export interface Exported {
	readonly events: number
	readonly pending: number
	readonly segments: ReadonlyArray<SegmentWritten>
}

/**
 * The store holds events of tags its registry does not declare: no read delivers them, so an export would
 * leave them out. Export with a registry that declares them. Final.
 *
 * @since 0.1.0
 * @public
 */
export class UnknownTagsHeld extends S.TaggedError<UnknownTagsHeld>()("UnknownTagsHeld", {
	tags: S.Array(S.Struct({ tag: S.String, count: S.Number })),
}) {}

/**
 * {@link toDirectory} was given a directory that already holds files: an older export's segments would
 * sit beside the new ones, and the import would refuse the mix. Export into an empty or absent directory.
 * Final for that directory.
 *
 * @since 0.1.0
 * @public
 */
export class DestinationNotEmpty extends S.TaggedError<DestinationNotEmpty>()("DestinationNotEmpty", {
	directory: S.String,
	entries: S.Array(S.String),
}) {}

/**
 * Writes the log of `store` (a store layer's built context) to `options.to`, as segments in position
 * order. Fails with what the destination fails with, with the store's read failure, or with
 * {@link UnknownTagsHeld}.
 *
 * **Example** (Exporting a store's log to memory)
 *
 * ```ts
 * import { Effect, Layer } from "effect"
 * import { Actor, Commands } from "causalog"
 * import { Memory } from "causalog/memory"
 * import { Export } from "causalog/store"
 * import { BookAdded, library } from "./library.js"
 *
 * export const exported = Effect.gen(function* () {
 *   const store = yield* Layer.build(Memory.layer(library))
 *   yield* Commands.run(BookAdded, { title: "Seeing Like a State", isbn: "978-0300078152" }).pipe(Effect.provide(store))
 *   const backup = Export.toMemory()
 *   const { events } = yield* Export.run(store, { to: backup.to })
 *   return { events, keys: [...backup.segments.keys()] } // { events: 1, keys: ["1-1.ndjson"] }
 * }).pipe(Actor.asSystem("backup"), Effect.scoped)
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const run = <E>(
	store: Context.Context<EventStore>,
	options: ExportOptions<E>
): Effect.Effect<Exported, E | ReadFailure | UnknownTagsHeld> =>
	Effect.gen(function* () {
		const size = options.segmentSize ?? defaultSegmentSize
		if (!Number.isSafeInteger(size) || size < 1)
			return yield* Effect.die(new RangeError(`Export.run: segmentSize must be a positive integer, not ${size}`))
		const reader = Context.get(store, EventStore)
		// Every event up to here, and none appended while the export runs.
		const at = (yield* reader.captureContext({})).at
		const upTo = Option.match(decodePosition(at), { onNone: () => 0, onSome: (envelope) => envelope.seq })
		const sequenced = Context.getOption(store, Sequenced)
		if (Option.isSome(sequenced) && sequenced.value.unregisteredTagsBetween !== undefined) {
			const unknown = yield* sequenced.value.unregisteredTagsBetween(0, upTo)
			if (unknown.length > 0)
				return yield* new UnknownTagsHeld({ tags: unknown.map(({ tag, count }) => ({ tag, count })) })
		}
		// Where each event authored here stands with the hub: each line says so, and the import keeps it so.
		const queue = Context.getOption(store, SyncQueue)
		const authored: ReadonlyMap<string, AuthoredSyncState> = Option.isNone(queue)
			? new Map()
			: queue.value.authoredStates !== undefined
				? yield* queue.value.authoredStates()
				: new Map(
						(yield* queue.value.getPendingChains("export")).flatMap((chain) =>
							chain.events.map((event): [string, AuthoredSyncState] => [String(event.id), { state: "pending" }])
						)
					)

		const written: Array<SegmentWritten> = []
		let pending = 0
		let after = 0
		const write = (place: SegmentPlace, lines: ReadonlyArray<SegmentLine>) => {
			const key = segmentKey(place.from, place.to)
			const { count, digest } = footerOf(place, lines)
			return Effect.as(options.to.write(key, segmentText(place, lines)), undefined).pipe(
				Effect.tap(() =>
					Effect.sync(() => {
						written.push({ key, from: place.from, to: place.to, count, digest })
						after = place.to
					})
				)
			)
		}

		const tags = Object.keys(reader.registry.events)
		if (tags.length > 0) {
			const events = reader.queryEncoded(Filter.tag(reader.registry, ...tags), { upTo: at })
				// The position was this store's own a moment ago.
				.pipe(Stream.catchTag("PositionFromAnotherInstance", (e) => Stream.die(e)))
			// One group held back, so the export knows which segment is the last.
			let held: { readonly from: number; readonly to: number; readonly lines: ReadonlyArray<SegmentLine> } | undefined
			let previous = 0
			yield* Stream.runForEach(Stream.grouped(events, size), (group: ReadonlyArray<EncodedEventNode>) =>
				Effect.suspend(() => {
					const positions = group.map((node) => sequenceOf(node))
					for (const position of positions) {
						// The format's ranges rest on it: a store that reads out of order is a bug, not a backup.
						if (position <= previous)
							return Effect.die(new Error(`Export.run: the store read position ${position} after ${previous}`))
						previous = position
					}
					const lines = group.map((node) => {
						const state = authored.get(String(node.id))
						if (state?.state === "pending") pending += 1
						return lineOf(node, state)
					})
					const before = held
					held = { from: positions[0]!, to: positions[positions.length - 1]!, lines }
					return before === undefined ? Effect.void : write({ ...before, after, last: false }, before.lines)
				})
			)
			const final = held
			if (final !== undefined) yield* write({ ...final, after, last: true }, final.lines)
		}
		// A store that holds no event: one segment, so the import can tell an empty export from a lost one.
		if (written.length === 0) yield* write({ from: 0, to: 0, after: 0, last: true }, [])
		return { events: written.reduce((n, segment) => n + segment.count, 0), pending, segments: written }
	})

/**
 * A destination in memory: `segments` holds each segment's text by its key.
 *
 * **Example** (The segments of an empty store)
 *
 * ```ts
 * import { Effect, Layer } from "effect"
 * import { Memory } from "causalog/memory"
 * import { Export } from "causalog/store"
 * import { library } from "./library.js"
 *
 * export const keys = Effect.gen(function* () {
 *   const backup = Export.toMemory()
 *   yield* Export.run(yield* Layer.build(Memory.layer(library)), { to: backup.to })
 *   return [...backup.segments.keys()] // ["0-0.ndjson"]: one segment, its footer alone
 * }).pipe(Effect.scoped)
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const toMemory = (): { readonly to: SegmentSink; readonly segments: ReadonlyMap<string, string> } => {
	const segments = new Map<string, string>()
	return { to: { write: (key, text) => Effect.sync(() => void segments.set(key, text)) }, segments }
}

/**
 * A destination in a directory, created when absent and refused when it holds anything
 * ({@link DestinationNotEmpty}): one file a segment, named by its key. A segment is written beside its
 * name and renamed into place, so a file of the segment's name is always whole.
 *
 * **Example** (Exporting into a directory)
 *
 * ```ts
 * import { Effect, Layer } from "effect"
 * import { Memory } from "causalog/memory"
 * import { Export } from "causalog/store"
 * import { library } from "./library.js"
 *
 * export const exported = Effect.gen(function* () {
 *   const to = yield* Export.toDirectory("backups/library") // DestinationNotEmpty if it holds files
 *   return yield* Export.run(yield* Layer.build(Memory.layer(library)), { to })
 * }).pipe(Effect.scoped) // FileSystem and Path: `NodeServices.layer`, from `@effect/platform-node`, provides them
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const toDirectory = (
	directory: string
): Effect.Effect<SegmentSink<PlatformError>, PlatformError | DestinationNotEmpty, FileSystem.FileSystem | Path.Path> =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem
		const path = yield* Path.Path
		if (yield* fs.exists(directory)) {
			const entries = yield* fs.readDirectory(directory)
			if (entries.length > 0) return yield* new DestinationNotEmpty({ directory, entries: [...entries].sort() })
		} else yield* fs.makeDirectory(directory, { recursive: true })
		return {
			write: (key, text) => {
				const file = path.join(directory, path.basename(key))
				const partial = `${file}.partial`
				return Effect.andThen(fs.writeFileString(partial, text), fs.rename(partial, file))
			},
		}
	})
