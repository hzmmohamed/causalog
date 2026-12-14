/**
 * The key-value store's layout: its keys, the record one event is stored as,
 * and the index of the events it holds.
 *
 * Under the store's prefix (default `causalog:`):
 *
 * - `meta:layout`: the layout version (this code knows {@link KV_LAYOUT_VERSION}),
 *   the index entry a migration step switches (`Migrations.ts`). A store
 *   recorded at a newer one is refused (`StoreLayoutTooNew`).
 * - `meta:migration:<n>`: step n's record, its name and the last phase it
 *   finished (`Migrations.ts`).
 * - `meta:instance`: the store's identity, minted on first open; positions
 *   carry it.
 * - `meta:next`: the next sequence number. Written with every append, so a
 *   deleted event's number is never reused; on open the store takes the larger
 *   of it and one past the highest stored number, so a write that stored an
 *   event but not the counter reuses nothing either.
 * - `event:<id>`: one event, everything the store keeps about it
 *   ({@link EventRecord}). The record is the commit: an event is held exactly
 *   when its key is there.
 * - `synced:<id>` (layout 2): the event, authored here, is recorded `Synced`.
 *   A mark is a few bytes, so recording a sync outcome no longer rewrites the
 *   event's record (payload and all); a mark without its event is ignored.
 *   Layout 1 kept the flag inside the record (`synced: true`).
 * - `verdict:<id>` (layout 3): the event, authored here and unsynced, was
 *   refused or quarantined by the hub: `{ outcome, reason }` as JSON
 *   (`SyncOutcome`). It is no longer pending; a `synced:` mark outranks it.
 *   Beside a `synced:` mark, `{ outcome: "Flagged", reason }`: the hub's
 *   flag on the uploaded event (TM02), counted under `syncProgress`'s
 *   `reasons` only. A store of an older layout reads it as outranked.
 * - `device:<origin>`: the hub's ledger record of a device (SEC04), as JSON.
 * - `quarantine:<id>`: an event the hub's admission quarantined (SEC02), with
 *   its reason, origin and receipt, as JSON; not an `event:` key, so no read
 *   of the log sees it. Neither needs a layout step: a store without them
 *   simply has none.
 * - `meta:hubToken` (layout 3): the last hub commit token recorded with a
 *   `Synced` outcome, as JSON.
 * - `meta:rewrite:<n>` (layout 4): the `n`th history rewrite swapped in
 *   (`AliasTable`, RW02): its record (id, transform, when, how many aliases)
 *   and its aliases `[old, new]`, as JSON. The store reads them all when it
 *   opens; an old id resolves through the newest rewrite that changed it.
 * - layout 5 (T51): a `synced:` mark's value is `{"hubSeq":<n>}`, the hub
 *   sequence of the commit token the event was acknowledged with (0: kept
 *   below every watermark after a restore), or `1` when no token named it;
 *   `meta:backupWatermark` is the hub's backup-safe watermark the device last
 *   recorded, `{ hubInstance, backupSafe, seq }` as JSON.
 *
 * The index (every event by id, in sequence order, and per tag in sequence
 * order) is not stored: each store builds it from the `event:` keys when it
 * opens and keeps it current from the backing's listener.
 */
import { DateTime } from "effect"

/** The layout version this code writes and reads. */
export const KV_LAYOUT_VERSION = 5

/** The store's keys under its prefix. */
export const keysFor = (prefix: string) => ({
	layout: `${prefix}meta:layout`,
	instance: `${prefix}meta:instance`,
	next: `${prefix}meta:next`,
	eventPrefix: `${prefix}event:`,
	event: (id: string) => `${prefix}event:${id}`,
	syncedPrefix: `${prefix}synced:`,
	synced: (id: string) => `${prefix}synced:${id}`,
	verdictPrefix: `${prefix}verdict:`,
	verdict: (id: string) => `${prefix}verdict:${id}`,
	hubToken: `${prefix}meta:hubToken`,
	backupWatermark: `${prefix}meta:backupWatermark`,
	migration: (step: number) => `${prefix}meta:migration:${step}`,
	devicePrefix: `${prefix}device:`,
	rewritePrefix: `${prefix}meta:rewrite:`,
	/** The `n`th rewrite (1, 2, …), zero-padded so the keys sort in order. */
	rewrite: (n: number) => `${prefix}meta:rewrite:${String(n).padStart(6, "0")}`,
	/** The hub's ledger record of a device (SEC04), by its origin. */
	device: (origin: string) => `${prefix}device:${origin}`,
	/** An event the hub's admission quarantined (SEC02), by its id: apart from `event:`, so no read sees it. */
	quarantinePrefix: `${prefix}quarantine:`,
	quarantine: (id: string) => `${prefix}quarantine:${id}`,
})

export type Keys = ReturnType<typeof keysFor>

/** One event as the store holds it, in its index. */
export interface EventNode {
	readonly id: string
	readonly tag: string
	/** The encoded payload, as hashed. */
	readonly payload: unknown
	readonly backlinks: Record<string, string>
	/** The event's ancestors (its causal past). */
	readonly flatIds: ReadonlyArray<string>
	/** The materialised backlink paths; none for a replicated event. */
	readonly backlinkPaths: Record<string, unknown>
	readonly sequenceNumber: number
	readonly occurredAt: DateTime.Utc
	readonly persistedAt: DateTime.Utc
	/** The payload revision (`docs/spec/event-id.md` §2), outside the id's preimage. */
	readonly rev?: number | undefined
	readonly isReplicated: boolean
	readonly isSynced: boolean
	/** The hub sequence of a synced event's acknowledgement (its `synced:` mark, layout 4); absent when unknown. */
	readonly hubSeq?: number | undefined
}

/** A `synced:` mark's value for a hub sequence, or for none known (layout 4). */
export const encodeSyncedMark = (hubSeq: number | undefined): string =>
	hubSeq === undefined ? "1" : JSON.stringify({ hubSeq })

/** The hub sequence a `synced:` mark names; `undefined` for `1` or anything else. */
export const decodeSyncedMark = (raw: string | undefined): number | undefined => {
	if (raw === undefined || raw === "1") return undefined
	try {
		const value = JSON.parse(raw) as { hubSeq?: unknown }
		return typeof value?.hubSeq === "number" && Number.isInteger(value.hubSeq) ? value.hubSeq : undefined
	} catch {
		return undefined
	}
}

/** `event:<id>`'s value, as JSON. Whether it is synced is its `synced:<id>` mark (layout 2). */
interface EventRecord {
	readonly tag: string
	readonly payload: unknown
	readonly backlinks: Record<string, string>
	readonly flatIds: ReadonlyArray<string>
	readonly backlinkPaths: Record<string, unknown>
	readonly sequence: number
	/** Epoch milliseconds. */
	readonly occurredAt: number
	/** Epoch milliseconds. */
	readonly persistedAt: number
	readonly rev?: number
	readonly replicated: boolean
}

export const encodeNode = (node: EventNode): string => {
	const record: EventRecord = {
		tag: node.tag,
		payload: node.payload,
		backlinks: node.backlinks,
		flatIds: node.flatIds,
		backlinkPaths: node.backlinkPaths,
		sequence: node.sequenceNumber,
		occurredAt: DateTime.toEpochMillis(node.occurredAt),
		persistedAt: DateTime.toEpochMillis(node.persistedAt),
		...(node.rev === undefined ? {} : { rev: node.rev }),
		replicated: node.isReplicated,
	}
	return JSON.stringify(record)
}

/**
 * A stored record as a node, synced when its mark is there (the mark's value,
 * or `undefined`); throws when it is not one.
 */
export const decodeNode = (id: string, raw: string, syncedMark: string | undefined): EventNode => {
	const record = JSON.parse(raw) as EventRecord
	if (
		typeof record !== "object" ||
		record === null ||
		typeof record.tag !== "string" ||
		typeof record.sequence !== "number" ||
		typeof record.occurredAt !== "number" ||
		typeof record.persistedAt !== "number"
	) {
		throw new Error(`not an event record: ${raw.slice(0, 200)}`)
	}
	return {
		id,
		tag: record.tag,
		payload: record.payload,
		backlinks: record.backlinks ?? {},
		flatIds: record.flatIds ?? [],
		backlinkPaths: record.backlinkPaths ?? {},
		sequenceNumber: record.sequence,
		occurredAt: DateTime.makeUnsafe(record.occurredAt),
		persistedAt: DateTime.makeUnsafe(record.persistedAt),
		rev: record.rev,
		isReplicated: record.replicated === true,
		isSynced: syncedMark !== undefined,
		hubSeq: decodeSyncedMark(syncedMark),
	}
}

/** Where `node` goes in a list sorted by sequence number: after every lower one. */
const insertSorted = (list: Array<EventNode>, node: EventNode) => {
	if (list.length === 0 || list[list.length - 1]!.sequenceNumber < node.sequenceNumber) {
		list.push(node)
		return
	}
	let lo = 0
	let hi = list.length
	while (lo < hi) {
		const mid = (lo + hi) >>> 1
		if (list[mid]!.sequenceNumber < node.sequenceNumber) lo = mid + 1
		else hi = mid
	}
	list.splice(lo, 0, node)
}

/**
 * The events a store holds: by id, in sequence order, and per tag in
 * sequence order. Every list is replaced, not changed in place, by a
 * deletion or a changed sync state, and only appended to (or inserted into) by an admission, so a
 * read that copied a list reads a snapshot.
 */
export class EventIndex {
	readonly byId = new Map<string, EventNode>()
	inSequence: Array<EventNode> = []
	byTag = new Map<string, Array<EventNode>>()
	/** The number the next event written here gets. */
	nextSequence = 1

	/** The highest number at or below which nothing more will appear. */
	get head(): number {
		return this.nextSequence - 1
	}

	/** Adds `node`; false when the index already holds its id. */
	admit(node: EventNode): boolean {
		if (this.byId.has(node.id)) return false
		this.byId.set(node.id, node)
		insertSorted(this.inSequence, node)
		const tagged = this.byTag.get(node.tag)
		if (tagged === undefined) this.byTag.set(node.tag, [node])
		else insertSorted(tagged, node)
		if (node.sequenceNumber >= this.nextSequence) this.nextSequence = node.sequenceNumber + 1
		return true
	}

	/**
	 * Swaps in new versions of held events (same id, same sequence number):
	 * a changed sync state. Every list is replaced, so a read that copied one
	 * keeps its snapshot. Nodes the index does not hold are ignored.
	 */
	replace(nodes: ReadonlyArray<EventNode>) {
		const changed = new Map<string, EventNode>()
		for (const node of nodes) {
			const held = this.byId.get(node.id)
			if (held === undefined || held.sequenceNumber !== node.sequenceNumber) continue
			this.byId.set(node.id, node)
			changed.set(node.id, node)
		}
		if (changed.size === 0) return
		const current = (node: EventNode) => changed.get(node.id) ?? node
		this.inSequence = this.inSequence.map(current)
		const byTag = new Map<string, Array<EventNode>>()
		for (const [tag, list] of this.byTag) byTag.set(tag, list.map(current))
		this.byTag = byTag
	}

	/** Removes these ids; numbers are never reused. */
	remove(ids: ReadonlySet<string>) {
		let removed = false
		for (const id of ids) removed = this.byId.delete(id) || removed
		if (!removed) return
		const kept = (node: EventNode) => !ids.has(node.id)
		this.inSequence = this.inSequence.filter(kept)
		const byTag = new Map<string, Array<EventNode>>()
		for (const [tag, nodes] of this.byTag) byTag.set(tag, nodes.filter(kept))
		this.byTag = byTag
	}
}

/** `meta:rewrite:<n>`'s value: a rewrite's record and its aliases (layout 4). */
export interface StoredRewrite {
	readonly record: {
		readonly id: string
		readonly transform: string
		readonly appliedAt: number
		readonly aliases: number
	}
	readonly pairs: ReadonlyArray<readonly [string, string]>
}

export const encodeStoredRewrite = (stored: StoredRewrite): string =>
	JSON.stringify({ ...stored.record, pairs: stored.pairs })

/** A stored rewrite; throws when it is not one. */
export const decodeStoredRewrite = (raw: string): StoredRewrite => {
	const value = JSON.parse(raw) as StoredRewrite["record"] & { readonly pairs: ReadonlyArray<readonly [string, string]> }
	if (typeof value.id !== "string" || !Array.isArray(value.pairs)) throw new Error(`not a rewrite record: ${raw.slice(0, 200)}`)
	return {
		record: { id: value.id, transform: value.transform, appliedAt: value.appliedAt, aliases: value.aliases },
		pairs: value.pairs,
	}
}
