/**
 * The segment format of `Export` and `Import` (BK01, `docs/architecture/operations.md` §1): the store's
 * log as NDJSON segments in position order, one stored event a line, the segment's key naming the position
 * range it holds, and a footer line with the digest of its ids. The one place the format is written and
 * read, so the two cannot drift.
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

/** The format a footer names: what `Import` reads, and what a later format must be told apart from. */
export const segmentFormat = "causalog-segment/1"

/** Events a segment holds when `Export.run` is given no `segmentSize` (operations.md §1). */
export const defaultSegmentSize = 10_000

/** The key of the segment holding positions `from` to `to`: `<from>-<to>.ndjson`. */
export const segmentKey = (from: number, to: number): string => `${from}-${to}.ndjson`

/** The position range a segment key names, or `undefined` when it names none. */
export const segmentRange = (key: string): readonly [number, number] | undefined => {
	const match = /(?:^|\/)(\d+)-(\d+)\.ndjson$/.exec(key)
	if (match === null) return undefined
	const from = Number(match[1])
	const to = Number(match[2])
	return Number.isSafeInteger(from) && Number.isSafeInteger(to) && from >= 1 && from <= to ? [from, to] : undefined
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
}

/** A segment's last line. */
export interface SegmentFooter {
	readonly format: typeof segmentFormat
	readonly from: number
	readonly to: number
	readonly count: number
	/** {@link segmentDigest} of the segment's ids, in line order. */
	readonly digest: string
}

/** The line of a stored event. */
export const lineOf = (node: EncodedEventNode): SegmentLine => ({
	id: String(node.id),
	tag: node.tag,
	payload: node.encodedPayload,
	occurredAt: DateTime.formatIso(node.occurredAt),
	persistedAt: DateTime.formatIso(node.stored.persistedAt),
	backlinks: node.parents,
	...(node.rev === undefined ? {} : { rev: node.rev }),
})

/** A segment's text: its lines, then its footer, each ending in `"\n"`. */
export const segmentText = (from: number, to: number, lines: ReadonlyArray<SegmentLine>): string => {
	const footer: SegmentFooter = {
		format: segmentFormat,
		from,
		to,
		count: lines.length,
		digest: segmentDigest(lines.map((line) => line.id)),
	}
	return [...lines, footer].map((line) => `${JSON.stringify(line)}\n`).join("")
}
