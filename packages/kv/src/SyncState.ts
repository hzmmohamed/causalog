/**
 * Where each event stands in the outbound queue, decided once: the one
 * definition of "pending, parked, or behind a parked event" that both
 * `getPendingChains` and `syncProgress` read, so the chains a device sends
 * and the counts it shows cannot disagree.
 */
import { DateTime } from "effect"
import { verdictReasons } from "causalog/internal"
import type { LocalTagStats } from "causalog/internal"

import type { EventNode } from "./Layout.js"

/**
 * One event's sync state. The seven states partition the store, as
 * {@link LocalTagStats}' counts do:
 *
 * - `received`: arrived from another store, never this one's to send;
 * - `localOnly`: authored here under a local-only tag, never sent;
 * - `uploaded`: authored here and recorded `Synced`;
 * - `refused`, `quarantined`: authored here, not synced, and recorded so
 *   (`SyncOutcome`): never offered again;
 * - `blocked`: authored here, not synced, and parked or behind a parked
 *   ancestor (one of its ancestors is parked);
 * - `pending`: authored here, not synced, and sendable.
 */
export type SyncState = "received" | "localOnly" | "uploaded" | "refused" | "quarantined" | "blocked" | "pending"

/**
 * A `verdict:<id>` mark's value: what the hub said of the event, and why. On
 * a synced event, `Flagged`: the hub's flag on it (`"older than last sync"`),
 * counted under `reasons` and nothing else.
 */
export interface Verdict {
	readonly outcome: "Refused" | "Quarantined" | "Flagged"
	readonly reason: string
}

/** The refusal or quarantine a mark records, for the pending rules; a flag is none. */
export const unsyncedVerdict = (verdict: Verdict | undefined): "Refused" | "Quarantined" | null =>
	verdict === undefined || verdict.outcome === "Flagged" ? null : verdict.outcome

/** What the classification reads beyond the event itself. */
export interface SyncStateContext {
	readonly localOnly: ReadonlySet<string>
	/**
	 * The ids of the parked events: authored here, not synced, and given up on
	 * after repeated refusal. Empty while `Synced` is the only outcome a store
	 * records (PR133 adds the outcomes that park).
	 */
	readonly parked: ReadonlySet<string>
	/** The recorded refusals and quarantines, by event id (`verdict:` marks). */
	readonly verdicts?: ReadonlyMap<string, Verdict>
}

/**
 * The sync state of `node`. Its ancestors (`flatIds`) are transitive, so
 * one intersection with the parked set decides "behind a parked event"; a
 * parked event is unsynced by definition, so no graph walk is needed.
 */
export const syncStateOf = (node: EventNode, context: SyncStateContext): SyncState => {
	if (node.isReplicated) return "received"
	if (context.localOnly.has(node.tag)) return "localOnly"
	if (node.isSynced) return "uploaded"
	const verdict = unsyncedVerdict(context.verdicts?.get(node.id))
	if (verdict !== null) return verdict === "Refused" ? "refused" : "quarantined"
	if (context.parked.size > 0 && (context.parked.has(node.id) || node.flatIds.some((id) => context.parked.has(id)))) {
		return "blocked"
	}
	return "pending"
}

/** The events {@link syncStateOf} calls `pending`, in the order given (sequence order). */
export const pendingNodes = (nodes: Iterable<EventNode>, context: SyncStateContext): Array<EventNode> => {
	const pending: Array<EventNode> = []
	for (const node of nodes) if (syncStateOf(node, context) === "pending") pending.push(node)
	return pending
}

/**
 * The per-tag counts of `nodes` by {@link syncStateOf}, with each tag's
 * oldest pending `occurredAt`.
 */
export const syncProgressOf = (nodes: Iterable<EventNode>, context: SyncStateContext): Array<LocalTagStats> => {
	const byTag = new Map<
		string,
		{ -readonly [K in keyof LocalTagStats]: LocalTagStats[K] }
	>()
	const verdicts = new Map<string, Array<Verdict>>()
	for (const node of nodes) {
		let stats = byTag.get(node.tag)
		if (stats === undefined) {
			stats = {
				tag: node.tag,
				uploaded: 0,
				pending: 0,
				blocked: 0,
				refused: 0,
				quarantined: 0,
				reasons: [],
				received: 0,
				localOnly: 0,
				oldestPendingAt: null,
			}
			byTag.set(node.tag, stats)
		}
		const state = syncStateOf(node, context)
		stats[state] += 1
		const verdict = context.verdicts?.get(node.id)
		if (
			verdict !== undefined &&
			(state === "refused" || state === "quarantined" || (state === "uploaded" && verdict.outcome === "Flagged"))
		) {
			const list = verdicts.get(node.tag) ?? []
			list.push(verdict)
			verdicts.set(node.tag, list)
		}
		if (state === "pending") {
			const occurredAt = DateTime.toEpochMillis(node.occurredAt)
			if (stats.oldestPendingAt === null || occurredAt < stats.oldestPendingAt) stats.oldestPendingAt = occurredAt
		}
	}
	for (const stats of byTag.values()) stats.reasons = verdictReasons(verdicts.get(stats.tag) ?? [])
	return [...byTag.values()]
}
