/**
 * A chain on the wire (`docs/spec/sync-protocol.md` §5): the events a device
 * wrote together, resolved (content addresses, no symbolic refs) and in
 * topological order. Unlike the draft chain a command builds, every backlink
 * is an event id.
 *
 * The core names the decoded shapes as types (`EventChain` and
 * `PersistedEvent` of `causalog/internal`, which a store's `SyncQueue` hands
 * out); this module holds their schemas and checks at compile time that they
 * decode to exactly those types.
 *
 * @module
 *
 * @since 0.1.0
 * @experimental
 */
import { Schema as S } from "effect"
import { EventIdSchema } from "causalog/store/authoring"

import type { EventChain, PersistedEvent } from "causalog/sync-ports"

// ============================================================================
// Schemas
// ============================================================================

/**
 * One event of a chain: exactly the fields its id hashes over, and the payload
 * revision the writer encoded with (`docs/spec/event-id.md` §2), outside the
 * id's preimage and absent for events stored before it was recorded.
 *
 * **No ancestor closure.** It used to carry one, which the receiver recomputed
 * anyway: upload bytes spent on an answer the other side refused to use.
 *
 * @since 0.1.0
 * @experimental
 */
export const WireEventSchema = S.Struct({
	id: EventIdSchema,
	tag: S.Trimmed.check(S.isNonEmpty()),
	payload: S.Unknown,
	backlinks: S.Record(S.String, EventIdSchema),
	occurredAt: S.DateTimeUtcFromString,
	rev: S.optional(S.Number),
}).annotate({
	identifier: "PersistedEvent",
	title: "Persisted Event",
	description: "A single event with resolved IDs ready for wire transmission",
})

/**
 * An ordered sequence of events forming a causal subgraph:
 * - events are topologically sorted (parents before children);
 * - every internal backlink references an earlier event of the chain;
 * - external backlinks reference events outside the chain (the hub must hold them);
 * - `chainId` is made by the device and names the chain's result;
 * - `origin` names the device that made the chain (DR-25: `deviceId` until version 3).
 *
 * @since 0.1.0
 * @experimental
 */
export const WireChainSchema = S.Struct({
	chainId: S.String.check(S.isUUID()),
	events: S.Array(WireEventSchema),
	createdAt: S.DateTimeUtcFromString,
	origin: S.Trimmed.check(S.isNonEmpty()),
}).annotate({
	identifier: "EventChain",
	title: "Event Chain",
	description: "An ordered sequence of causally-related events for synchronization",
})

// The schemas decode to exactly the core's types.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
const sameEvent: Same<typeof WireEventSchema.Type, PersistedEvent> = true
const sameChain: Same<typeof WireChainSchema.Type, EventChain> = true
void sameEvent
void sameChain

// ============================================================================
// Checks
// ============================================================================

/**
 * A backlink to an event outside the chain; the hub checks it against its store.
 *
 * @since 0.1.0
 * @experimental
 */
export interface ExternalBacklink {
	/** The id of the event within this chain that has the external backlink. */
	readonly eventId: string
	/** The backlink's name. */
	readonly backlinkKey: string
	/** The target event's id (outside this chain). */
	readonly targetId: string
}

/**
 * The result of {@link validateInternal}.
 *
 * @since 0.1.0
 * @experimental
 */
export type ValidationResult =
	| { readonly _tag: "Valid" }
	| {
			readonly _tag: "Invalid"
			readonly eventIndex: number
			readonly eventId: string
			readonly backlinkKey: string
			readonly targetId: string
			readonly reason: string
	  }

/**
 * The ids of the chain's own events.
 *
 * **Example** (The chain's own events)
 *
 * ```ts
 * import { WireChain, type EventChain } from "@causalog/sync"
 *
 * declare const chain: EventChain
 *
 * export const ids = WireChain.internalIds(chain)
 * // Set<string> of the chain's event ids
 * export const isInternal = (eventId: string) => ids.has(eventId)
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const internalIds = (chain: EventChain): Set<string> => new Set(chain.events.map((e) => e.id))

/**
 * The backlinks to events outside the chain, which the hub must check against its store.
 *
 * **Example** (What the hub must already hold)
 *
 * ```ts
 * import { WireChain, type EventChain } from "@causalog/sync"
 *
 * declare const chain: EventChain
 *
 * export const targets = WireChain.externalBacklinks(chain).map((link) => link.targetId)
 * // the ids of events outside the chain its events link to
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const externalBacklinks = (chain: EventChain): ExternalBacklink[] => {
	const internal = internalIds(chain)
	const externals: ExternalBacklink[] = []
	for (const event of chain.events) {
		for (const [key, targetId] of Object.entries(event.backlinks)) {
			if (!internal.has(targetId)) externals.push({ eventId: event.id, backlinkKey: key, targetId })
		}
	}
	return externals
}

/**
 * Checks that every backlink to an event of the chain points to an earlier one
 * (so the chain has no cycle). Backlinks out of the chain are the store's to
 * check.
 *
 * **Example** (Checking a chain's order)
 *
 * ```ts
 * import { WireChain, type EventChain } from "@causalog/sync"
 *
 * declare const chain: EventChain
 *
 * const result = WireChain.validateInternal(chain)
 * export const problem = result._tag === "Invalid" ? result.reason : undefined
 * // undefined when every internal backlink points to an earlier event
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const validateInternal = (chain: EventChain): ValidationResult => {
	const seen = new Set<string>()
	const internal = internalIds(chain)
	for (let i = 0; i < chain.events.length; i++) {
		const event = chain.events[i]
		for (const [key, targetId] of Object.entries(event.backlinks)) {
			if (internal.has(targetId) && !seen.has(targetId)) {
				return {
					_tag: "Invalid",
					eventIndex: i,
					eventId: event.id,
					backlinkKey: key,
					targetId,
					reason: `Backlink to event "${targetId}" appears before it is defined in the chain`,
				}
			}
		}
		seen.add(event.id)
	}
	return { _tag: "Valid" }
}
