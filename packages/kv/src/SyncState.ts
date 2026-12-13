/**
 * Where each event stands in the outbound queue, decided once: the one
 * definition of "pending, parked, or behind a parked event" that both
 * `getPendingChains` and `syncProgress` read, so the chains a device sends
 * and the counts it shows cannot disagree.
 */
import { DateTime } from "effect"
import type { LocalTagStats } from "causalog/internal"

import type { EventNode } from "./Layout.js"

/**
 * One event's sync state. The five states partition the store, as
 * {@link LocalTagStats}' counts do:
 *
 * - `received`: arrived from another store, never this one's to send;
 * - `localOnly`: authored here under a local-only tag, never sent;
 * - `uploaded`: authored here and recorded `Synced`;
 * - `blocked`: authored here, not synced, and parked or behind a parked
 *   ancestor (one of its ancestors is parked);
 * - `pending`: authored here, not synced, and sendable.
 */
export type SyncState = "received" | "localOnly" | "uploaded" | "blocked" | "pending"

/** What the classification reads beyond the event itself. */
export interface SyncStateContext {
	readonly localOnly: ReadonlySet<string>
	/**
	 * The ids of the parked events: authored here, not synced, and given up on
	 * after repeated refusal. Empty while `Synced` is the only outcome a store
	 * records (PR133 adds the outcomes that park).
	 */
	readonly parked: ReadonlySet<string>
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
	for (const node of nodes) {
		let stats = byTag.get(node.tag)
		if (stats === undefined) {
			stats = { tag: node.tag, uploaded: 0, pending: 0, blocked: 0, received: 0, localOnly: 0, oldestPendingAt: null }
			byTag.set(node.tag, stats)
		}
		const state = syncStateOf(node, context)
		stats[state] += 1
		if (state === "pending") {
			const occurredAt = DateTime.toEpochMillis(node.occurredAt)
			if (stats.oldestPendingAt === null || occurredAt < stats.oldestPendingAt) stats.oldestPendingAt = occurredAt
		}
	}
	return [...byTag.values()]
}
