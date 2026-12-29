/**
 * The segment format of `Export` and `Import` (BK01, `docs/architecture/operations.md` §1): the store's
 * log as NDJSON segments in position order, one stored event a line, the segment's key naming the position
 * range it holds, and a footer line with the digest of its ids that chains the segments: each footer names
 * where the previous segment ended, and the last one says it is the last. The one place the format is
 * written and read, so the two cannot drift.
 *
 * Not an entry of its own: `Export` and `Import` (in `causalog/store`) are its public face.
 *
 * @internal
 * @module
 */
import { sha256 } from "@noble/hashes/sha2.js"
import { bytesToHex } from "@noble/hashes/utils.js"
import { DateTime } from "effect"

import type { EncodedEventNode } from "./EventStore.js"
import type { AuthoredSyncState } from "./SyncPorts.js"

/** The format a footer names: what `Import` reads, and what a later format must be told apart from. */
export const segmentFormat = "causalog-segment/1"

/**
 * Events a segment holds when `Export.run` is given no `segmentSize` (operations.md §1).
 *
 * @since 0.1.0
 * @public
 */
export const defaultSegmentSize = 10_000

/** The key of the segment holding positions `from` to `to`: `<from>-<to>.ndjson`. */
export const segmentKey = (from: number, to: number): string => `${from}-${to}.ndjson`

/** A file name that is a segment key. */
export const isSegmentKey = (name: string): boolean => /^\d+-\d+\.ndjson$/.test(name)

/**
 * The position range a segment key names, or `undefined` when it names none. `0-0` is the one segment of
 * an export of a store that held no event.
 */
export const segmentRange = (key: string): readonly [number, number] | undefined => {
	const match = /(?:^|\/)(\d+)-(\d+)\.ndjson$/.exec(key)
	if (match === null) return undefined
	const from = Number(match[1])
	const to = Number(match[2])
	if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to)) return undefined
	return (from >= 1 && from <= to) || (from === 0 && to === 0) ? [from, to] : undefined
}

/** SHA-256, hex, over the segment's event ids joined by `"\n"` (operations.md §1). */
export const segmentDigest = (ids: ReadonlyArray<string>): string =>
	bytesToHex(sha256(new TextEncoder().encode(ids.join("\n"))))

/** One line of a segment: an event in stored form. */
export interface SegmentLine {
	readonly id: string
	readonly tag: string
	/** The payload as stored: the canonical form the id was hashed from. */
	readonly payload: unknown
	/** ISO 8601, whole milliseconds. */
	readonly occurredAt: string
	/** ISO 8601: when the exporting store stored it. */
	readonly persistedAt: string
	/** The backlinks exactly as stored, the record the id was hashed from. */
	readonly backlinks: Readonly<Record<string, string>>
	/** The payload revision it was written at, outside the id; absent for revision 0 recorded before revisions were. */
	readonly rev?: number
	/**
	 * Its sync state on the exporting store, for an event authored there (at most one of the four; none for a
	 * received event, or an uploaded one the store keeps no state for). `pending`: still to send. `uploaded`:
	 * acknowledged by the hub, with the hub's `flag` when it put one. `refused`, `quarantined`: the hub's
	 * verdict at admission, with its reason.
	 */
	readonly pending?: true
	readonly uploaded?: true
	readonly flag?: string
	readonly refused?: string
	readonly quarantined?: string
}

/** A segment's last line. */
export interface SegmentFooter {
	readonly format: typeof segmentFormat
	readonly from: number
	readonly to: number
	/** Where the previous segment ended (its `to`); 0 for the first. */
	readonly after: number
	readonly count: number
	/** {@link segmentDigest} of the segment's ids, in line order. */
	readonly digest: string
	/** Present, `true`, on the export's last segment. */
	readonly last?: true
}

/** A line's sync-state fields for `authored`: none for a received event. */
export const syncFieldsOf = (authored: AuthoredSyncState | undefined): Partial<SegmentLine> => {
	switch (authored?.state) {
		case undefined:
			return {}
		case "pending":
			return { pending: true }
		case "uploaded":
			return authored.flag === undefined ? { uploaded: true } : { uploaded: true, flag: authored.flag }
		case "refused":
			return { refused: authored.reason }
		case "quarantined":
			return { quarantined: authored.reason }
	}
}

/** The line of a stored event, with its sync state when it was authored on the exporting store. */
export const lineOf = (node: EncodedEventNode, authored: AuthoredSyncState | undefined): SegmentLine => ({
	id: String(node.id),
	tag: node.tag,
	payload: node.encodedPayload,
	occurredAt: DateTime.formatIso(node.occurredAt),
	persistedAt: DateTime.formatIso(node.stored.persistedAt),
	backlinks: node.parents,
	...(node.rev === undefined ? {} : { rev: node.rev }),
	...syncFieldsOf(authored),
})

/** What a segment's footer says beside its lines. */
export interface SegmentPlace {
	readonly from: number
	readonly to: number
	readonly after: number
	readonly last: boolean
}

/** A segment's footer for `lines` at `place`. */
export const footerOf = (place: SegmentPlace, lines: ReadonlyArray<SegmentLine>): SegmentFooter => ({
	format: segmentFormat,
	from: place.from,
	to: place.to,
	after: place.after,
	count: lines.length,
	digest: segmentDigest(lines.map((line) => line.id)),
	...(place.last ? { last: true as const } : {}),
})

/** A segment's text: its lines, then its footer, each ending in `"\n"`. */
export const segmentText = (place: SegmentPlace, lines: ReadonlyArray<SegmentLine>): string =>
	[...lines, footerOf(place, lines)].map((line) => `${JSON.stringify(line)}\n`).join("")
