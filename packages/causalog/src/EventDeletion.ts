/**
 * What every store shares for `Prunable.deleteEvents`: which tags may hold
 * an event's children, the refusal rules, and the order deletions are written
 * in.
 *
 * The rules (the same in all four stores):
 * - An event may go only if no stored event outside the deletion has it in
 *   its causal past (`flat_ids` / `flatIds`, the transitive ancestor set; an
 *   added backlink points into it too, see BacklinkMigration.ts). Otherwise
 *   `HAS_DESCENDANTS`: the DAG's guarantee that a backlink's parent is there
 *   would break for that descendant.
 * - An event authored here and not yet synced may not go, unless its tag is
 *   local-only (`PENDING`): it exists nowhere else. A replicated event may go
 *   (the hub holds it), and so may a synced one.
 * - On a device store (one that records the hub's backup-safe watermark,
 *   `SyncWatermark`), a synced event may go only once the hub has declared it
 *   below that watermark (`ABOVE_BACKUP_WATERMARK`, T51,
 *   `docs/architecture/operations.md` §1): until then a restore of the hub
 *   could lose it, and the device must still hold it to offer it again.
 * - An event of a negating tag (`RetentionOptions.negatingTags`: a
 *   revocation, a return) may not go while an event it backlinks stays
 *   (`NEGATES_HELD`): the event it negates would look live again, and a
 *   check it refused would pass. Going together with all of them is fine. A
 *   backlink's parent is held whenever its child is (stores refuse an event
 *   whose parents they lack, and refuse to delete a parent with a child), so
 *   "stays" is "not in this deletion".
 * - A refusal refuses the whole call: nothing is deleted. One reason per
 *   event: `PENDING`, else `ABOVE_BACKUP_WATERMARK`, else
 *   `HAS_DESCENDANTS`, else `NEGATES_HELD`.
 *
 * Ids are content addresses, so a deletion never changes another event's id.
 */
import { Array as Arr, Order } from "effect"

import { backlinkMigrationsOf } from "./BacklinkMigration.js"
import { backlinkTargets } from "./EventRegistry.js"
import { EventDeletionRefused } from "./StoreErrors.js"

import type { SealedEventRegistry } from "./EventRegistry.js"
import type { DeletionRefusalReason } from "./StoreErrors.js"

/**
 * For each tag, the tags whose events may backlink it directly: by the
 * registry's backlinks or an added one (`addBacklink`; the registry never
 * removes a backlink, so this covers every event ever stored). A stored
 * descendant implies a stored direct child (stores refuse an event whose
 * parents they lack, and refuse to delete an event with a child), so checking
 * these tags' events finds every descendant.
 *
 * Bound: one pass over the registry (~260 tags), once per store.
 */
export const childTagsByParent = (
	registry: SealedEventRegistry
): ReadonlyMap<string, ReadonlySet<string>> =>
	Object.entries(registry.events).reduce((byParent, [childTag, definition]) => {
		const targets = [
			...Object.values(definition.backlinks).flatMap(backlinkTargets),
			...backlinkMigrationsOf(registry, childTag).flatMap((spec) => spec.targets),
		]
		targets.forEach((parent) => {
			const children = byParent.get(parent) ?? new Set<string>()
			children.add(childTag)
			byParent.set(parent, children)
		})
		return byParent
	}, new Map<string, Set<string>>())

/** A stored event a deletion names, as the refusal rules need it. */
export interface DeletionCandidate {
	readonly id: string
	readonly tag: string
	/** Authored here, unsynced, and not of a local-only tag. */
	readonly pending: boolean
	/**
	 * Synced, and not below the hub's backup-safe watermark the device last
	 * recorded ({@link aboveBackupWatermark}). Device stores only; absent is
	 * false.
	 */
	readonly aboveWatermark?: boolean
	/**
	 * The ids its stored backlinks point at. Read only for an event of a
	 * negating tag, so a store may leave it out for the others.
	 */
	readonly backlinks?: ReadonlyArray<string>
}

interface Refusal {
	readonly id: string
	readonly reason: DeletionRefusalReason
}

/**
 * Every refusal among `candidates`, given the candidates that a stored event
 * outside the deletion descends from and the store's negating tags. Empty
 * when the deletion may go ahead.
 */
export const refusalsOf = (
	candidates: ReadonlyArray<DeletionCandidate>,
	withDescendants: ReadonlySet<string>,
	negatingTags: ReadonlySet<string> = new Set()
): ReadonlyArray<Refusal> => {
	const deleting = new Set(candidates.map((candidate) => candidate.id))
	const negatesHeld = (candidate: DeletionCandidate) =>
		negatingTags.has(candidate.tag) && (candidate.backlinks ?? []).some((target) => !deleting.has(target))
	return candidates.flatMap(
		(candidate): ReadonlyArray<Refusal> =>
			candidate.pending
				? [{ id: candidate.id, reason: "PENDING" }]
				: candidate.aboveWatermark === true
					? [{ id: candidate.id, reason: "ABOVE_BACKUP_WATERMARK" }]
					: withDescendants.has(candidate.id)
					? [{ id: candidate.id, reason: "HAS_DESCENDANTS" }]
					: negatesHeld(candidate)
						? [{ id: candidate.id, reason: "NEGATES_HELD" }]
						: []
	)
}

/**
 * Whether a device store must keep an event for the backup-safe watermark
 * (T51): authored here, synced, and not known to be at or below `watermark`,
 * the hub sequence the device last recorded as backup-safe for the hub it
 * talks to. `hubSeq` is the hub sequence the event was acknowledged at (its
 * chain's hub commit token); `undefined` when no token named it, so it is
 * never known to be below. With no watermark recorded, every synced event is
 * kept.
 */
export const aboveBackupWatermark = (
	event: {
		readonly tag: string
		readonly isReplicated: boolean
		readonly isSynced: boolean
		readonly hubSeq?: number | null | undefined
	},
	localOnly: ReadonlySet<string>,
	watermark: number | undefined
): boolean =>
	!event.isReplicated &&
	event.isSynced &&
	!localOnly.has(event.tag) &&
	(watermark === undefined || event.hubSeq === undefined || event.hubSeq === null || event.hubSeq > watermark)

/** The refusal to fail with, when there is one. */
export const refusalOf = (
	candidates: ReadonlyArray<DeletionCandidate>,
	withDescendants: ReadonlySet<string>,
	negatingTags: ReadonlySet<string> = new Set()
): EventDeletionRefused | null => {
	const refused = refusalsOf(candidates, withDescendants, negatingTags)
	return refused.length === 0 ? null : new EventDeletionRefused({ refused })
}

/** A stored backlinks value's ids: a key holds one id, or none when an optional backlink is absent. */
export const backlinkIdsOf = (backlinks: unknown): ReadonlyArray<string> =>
	backlinks !== null && typeof backlinks === "object"
		? Object.values(backlinks).flatMap((value): ReadonlyArray<string> =>
				typeof value === "string" ? [value] : Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []
			)
		: []

/**
 * Descendants before their ancestors: a descendant's ancestor set strictly
 * contains its ancestor's (and the ancestor itself), so it is strictly larger.
 * A store without transactions (KV) writes in this order, so a crash midway
 * leaves no event whose parent is gone.
 */
export const descendantsFirst = <A extends { readonly flatIds: ReadonlyArray<string> }>(
	entries: ReadonlyArray<A>
): ReadonlyArray<A> =>
	Arr.sort(entries, Order.flip(Order.mapInput(Order.Number, (entry: A) => entry.flatIds.length)))
